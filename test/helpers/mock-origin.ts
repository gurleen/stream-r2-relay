/**
 * A fake Cloudflare Stream origin serving an advancing live HLS stream.
 * Layout modelled on Stream: /<inputId>/manifest/video.m3u8 master with
 * relative rendition URIs, fMP4 (EXT-X-MAP) or TS segments.
 */
export interface MockRendition {
  id: string;
  kind: "video" | "audio";
  resolution?: string;
  bandwidth: number;
}

export interface MockOriginOptions {
  inputId?: string;
  fmp4?: boolean;
  liveWindow?: number;
  startSeq?: number;
  targetDuration?: number;
  renditions?: MockRendition[];
}

export const DEFAULT_RENDITIONS: MockRendition[] = [
  { id: "r1074573593", kind: "audio", bandwidth: 128000 },
  { id: "r1074573602", kind: "video", resolution: "1280x720", bandwidth: 2418000 },
  { id: "r1074573604", kind: "video", resolution: "640x360", bandwidth: 718000 },
];

export class MockStreamOrigin {
  readonly base = "https://customer-testcode.cloudflarestream.com";
  readonly inputId: string;
  readonly fmp4: boolean;
  liveWindow: number;
  targetDuration: number;
  renditions: MockRendition[];
  /** First sequence number of the current broadcast. */
  startSeq: number;
  /** Number of segments produced in the current broadcast. */
  produced = 0;
  ended = false;
  /** Init segment version (bumps change the EXT-X-MAP URI). */
  initVersion = 0;
  /** Sequence numbers whose segment is preceded by a source EXT-X-DISCONTINUITY. */
  sourceDiscontinuities = new Set<number>();
  /** Paths that return 404. */
  missing = new Set<string>();
  requests: string[] = [];
  epochMs = Date.UTC(2026, 11, 5, 18, 0, 0);

  constructor(opts: MockOriginOptions = {}) {
    this.inputId = opts.inputId ?? "input123";
    this.fmp4 = opts.fmp4 ?? true;
    this.liveWindow = opts.liveWindow ?? 4;
    this.startSeq = opts.startSeq ?? 100;
    this.targetDuration = opts.targetDuration ?? 4;
    this.renditions = opts.renditions ?? DEFAULT_RENDITIONS;
  }

  get masterUrl(): string {
    return `${this.base}/${this.inputId}/manifest/video.m3u8`;
  }

  /** Produce `n` more segments. */
  advance(n = 1): void {
    this.produced += n;
  }

  /** Simulate a reconnect: Stream starts a new sequence. */
  restartBroadcast(startSeq: number, produced = 1): void {
    this.startSeq = startSeq;
    this.produced = produced;
    this.ended = false;
  }

  get lastSeq(): number {
    return this.startSeq + this.produced - 1;
  }

  segmentBytes(renditionId: string, seq: number): Uint8Array<ArrayBuffer> {
    const text = `segment ${renditionId} #${seq} `.repeat(20);
    const body = new TextEncoder().encode(text);
    const out = new Uint8Array(body.length + 1);
    out[0] = this.fmp4 ? 0x00 : 0x47;
    out.set(body, 1);
    return out;
  }

  initBytes(renditionId: string): Uint8Array<ArrayBuffer> {
    return new TextEncoder().encode(`ftypmoov init ${renditionId} v${this.initVersion}`) as Uint8Array<ArrayBuffer>;
  }

  masterText(): string {
    const audio = this.renditions.find((r) => r.kind === "audio");
    const lines = ["#EXTM3U", "#EXT-X-VERSION:6", "#EXT-X-INDEPENDENT-SEGMENTS"];
    if (audio) {
      lines.push(
        `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_audio",NAME="original",LANGUAGE="und",DEFAULT=YES,AUTOSELECT=YES,URI="stream_t9f8e_${audio.id}.m3u8"`,
      );
    }
    for (const r of this.renditions.filter((x) => x.kind === "video")) {
      lines.push(
        `#EXT-X-STREAM-INF:RESOLUTION=${r.resolution},CODECS="avc1.4d401f,mp4a.40.2",BANDWIDTH=${r.bandwidth}${audio ? ',AUDIO="group_audio"' : ""},FRAME-RATE=30.000`,
      );
      lines.push(`stream_t9f8e_${r.id}.m3u8`);
    }
    return lines.join("\n") + "\n";
  }

  mediaText(renditionId: string): string {
    const first = Math.max(this.startSeq, this.lastSeq - this.liveWindow + 1);
    const lines = [
      "#EXTM3U",
      `#EXT-X-VERSION:${this.fmp4 ? 6 : 3}`,
      `#EXT-X-TARGETDURATION:${this.targetDuration}`,
      `#EXT-X-MEDIA-SEQUENCE:${first}`,
      "#EXT-X-INDEPENDENT-SEGMENTS",
    ];
    if (this.fmp4) lines.push(`#EXT-X-MAP:URI="init_${renditionId}_v${this.initVersion}.mp4"`);
    const ext = this.fmp4 ? "m4s" : "ts";
    for (let seq = first; seq <= this.lastSeq; seq++) {
      if (this.sourceDiscontinuities.has(seq)) lines.push("#EXT-X-DISCONTINUITY");
      const pdt = new Date(this.epochMs + seq * this.targetDuration * 1000).toISOString();
      lines.push(`#EXT-X-PROGRAM-DATE-TIME:${pdt}`);
      lines.push(`#EXTINF:${this.targetDuration}.000,`);
      lines.push(`seg_${seq}_${renditionId}.${ext}`);
    }
    if (this.ended) lines.push("#EXT-X-ENDLIST");
    return lines.join("\n") + "\n";
  }

  fetch = async (input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    this.requests.push(url.pathname);
    if (url.origin !== this.base) return new Response("wrong origin", { status: 502 });
    const path = url.pathname;
    if (this.missing.has(path)) return new Response("not found", { status: 404 });
    const prefix = `/${this.inputId}/manifest/`;
    if (!path.startsWith(prefix)) return new Response("not found", { status: 404 });
    const file = path.slice(prefix.length);
    if (file === "video.m3u8") return playlist(this.masterText());
    let m = /^stream_t9f8e_(r\d+)\.m3u8$/.exec(file);
    if (m) {
      if (!this.renditions.some((r) => r.id === m![1])) return new Response("not found", { status: 404 });
      return playlist(this.mediaText(m[1]!));
    }
    m = /^init_(r\d+)_v(\d+)\.mp4$/.exec(file);
    if (m) return new Response(this.initBytes(m[1]!));
    m = /^seg_(\d+)_(r\d+)\.(m4s|ts)$/.exec(file);
    if (m) {
      const seq = Number(m[1]);
      const first = Math.max(this.startSeq, this.lastSeq - this.liveWindow + 1);
      if (seq < first || seq > this.lastSeq) return new Response("gone", { status: 404 });
      return new Response(this.segmentBytes(m[2]!, seq));
    }
    return new Response("not found", { status: 404 });
  };

  countRequests(pred: (path: string) => boolean): number {
    return this.requests.filter(pred).length;
  }
}

function playlist(text: string): Response {
  return new Response(text, { headers: { "content-type": "application/vnd.apple.mpegurl" } });
}
