/**
 * The relay loop, independent of Durable Object plumbing so it can be tested
 * with an in-memory store and a mocked Stream origin.
 *
 * Per tick:
 *  1. Re-read the master playlist on start, every `masterRefreshMs`, and after
 *     any 404 on a rendition playlist.
 *  2. For each rendition, fetch its playlist and diff against the last copied
 *     source media sequence number.
 *  3. Copy each new segment: GET, AES-128 encrypt (IV = OUR media sequence
 *     number), PUT with an immutable Cache-Control. fMP4 init sections are
 *     copied once per distinct EXT-X-MAP, unencrypted (see playlist writer).
 *  4. Only after every new segment is stored, write the rendition playlist.
 *  5. Write the master once every rendition playlist exists, and again when
 *     the rendition set changes.
 *  6. On source EXT-X-ENDLIST, or after a stop request plus grace with no new
 *     segments, append EXT-X-ENDLIST and stop.
 *
 * Our media sequence numbers are our own contiguous counter (starting at
 * Stream's first copied number). Gaps (missed segments, relay restarts) and
 * source resets (streamer reconnects) become EXT-X-DISCONTINUITY tags.
 */
import { encryptSegment, ivForSequence } from "../crypto/aes";
import { type AttrList, getAttr, removeAttr } from "../hls/attrs";
import { PLAYLIST_CONTENT_TYPE, contentTypeForKey, segmentExtension } from "../hls/media-types";
import {
  type KeyTag,
  type MasterPlaylist,
  type MediaPlaylist,
  type MediaSegment,
  isMasterPlaylist,
  parseMasterPlaylist,
  parseMediaPlaylist,
  writeMasterPlaylist,
  writeMediaPlaylist,
} from "../hls/playlist";
import type { ObjectStore } from "../storage/object-store";
import type { RelayState, RenditionState, WindowEntry } from "./state";

export const SEGMENT_CACHE_CONTROL = "public, max-age=31536000, immutable";
export const PLAYLIST_CACHE_CONTROL = "no-cache";

export interface RelayConfig {
  windowSegments: number;
  /** URI written into EXT-X-KEY, e.g. "/keys/<streamId>". */
  keyUri: string;
  masterRefreshMs: number;
  disconnectGraceMs: number;
  /** Fixed poll interval; default is half the target duration clamped to 1–2 s. */
  pollIntervalMs?: number;
}

export interface RelayDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  store: ObjectStore;
  now: () => number;
  manifestUrl: () => Promise<string>;
  segmentKey: CryptoKey;
  log?: (msg: string) => void;
}

export interface TickResult {
  /** Delay until the next tick, or null when the relay has stopped. */
  nextDelayMs: number | null;
  copied: number;
}

class RetryLater extends Error {}

/**
 * Decodes a playlist body as UTF-8. (workerd warns when .text() is called on
 * an application/vnd.apple.mpegurl body, so decode the bytes explicitly.)
 */
async function readText(res: Response): Promise<string> {
  return new TextDecoder().decode(await res.arrayBuffer());
}

export function streamPrefix(streamId: string): string {
  return `live/${streamId}`;
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "x";
}

function rangeHeader(byterange: string | undefined): Record<string, string> {
  if (!byterange) return {};
  const [len, off] = byterange.split("@");
  const n = Number(len);
  const o = Number(off ?? 0);
  return { range: `bytes=${o}-${o + n - 1}` };
}

export class RelayEngine {
  constructor(
    readonly state: RelayState,
    private readonly cfg: RelayConfig,
    private readonly deps: RelayDeps,
  ) {}

  private get prefix(): string {
    return streamPrefix(this.state.streamId);
  }

  private log(msg: string): void {
    this.deps.log?.(`[relay ${this.state.streamId}] ${msg}`);
  }

  /** Begin (or resume) relaying. Idempotent while running. */
  start(): void {
    const s = this.state;
    const now = this.deps.now();
    if (s.status === "running") return;
    if (s.status === "stopping") {
      // Reconnected within the grace period: keep going, gap detection handles the rest.
      s.status = "running";
      s.stopRequestedAt = null;
      return;
    }
    // idle, or a new broadcast after an ended one.
    s.status = "running";
    s.startedAt = now;
    s.stopRequestedAt = null;
    s.masterStale = true;
    for (const r of Object.values(s.renditions)) {
      r.ended = false;
      r.sourceEnded = false;
      r.lastSourceSeq = null;
      r.pendingDiscontinuity = r.window.length > 0;
    }
  }

  /** Stop after the grace period once no new segments arrive. */
  requestStop(): void {
    const s = this.state;
    if (s.status !== "running") return;
    s.status = "stopping";
    s.stopRequestedAt = this.deps.now();
  }

  async tick(): Promise<TickResult> {
    const s = this.state;
    if (s.status !== "running" && s.status !== "stopping") return { nextDelayMs: null, copied: 0 };
    s.ticks++;
    const now = this.deps.now();

    if (s.masterStale || s.masterFetchedAt === null || now - s.masterFetchedAt >= this.cfg.masterRefreshMs) {
      await this.refreshMaster();
    }

    const polled = this.pollable();
    const counts = await Promise.all(polled.map((r) => this.pollRendition(r)));
    let copied = counts.reduce((a, b) => a + b, 0);

    if (s.masterStale) {
      // A rendition playlist 404'd: the rendition set may have changed.
      await this.refreshMaster();
      const fresh = this.pollable().filter((r) => !polled.includes(r));
      const more = await Promise.all(fresh.map((r) => this.pollRendition(r)));
      copied += more.reduce((a, b) => a + b, 0);
    }

    await this.maybeWriteMaster();

    const active = Object.values(s.renditions).filter((r) => r.active && r.window.length > 0);
    const allSourceEnded = active.length > 0 && active.every((r) => r.sourceEnded);
    const graceOver =
      s.status === "stopping" &&
      s.stopRequestedAt !== null &&
      now - s.stopRequestedAt >= this.cfg.disconnectGraceMs &&
      copied === 0;
    if (allSourceEnded || graceOver) {
      await this.finish();
      return { nextDelayMs: null, copied };
    }
    return { nextDelayMs: this.interval(), copied };
  }

  private pollable(): RenditionState[] {
    return Object.values(this.state.renditions).filter((r) => r.active && !r.ended);
  }

  private interval(): number {
    if (this.cfg.pollIntervalMs) return this.cfg.pollIntervalMs;
    const tds = Object.values(this.state.renditions)
      .filter((r) => r.active && r.targetDuration > 0)
      .map((r) => r.targetDuration);
    if (tds.length === 0) return 1000;
    return Math.min(2000, Math.max(1000, (Math.min(...tds) * 1000) / 2));
  }

  // -------------------------------------------------------------------------
  // Master playlist
  // -------------------------------------------------------------------------

  private async refreshMaster(): Promise<void> {
    const s = this.state;
    const url = await this.deps.manifestUrl();
    s.masterFetchedAt = this.deps.now();
    let res: Response;
    try {
      res = await this.deps.fetch(url);
    } catch (e) {
      s.lastError = `master fetch failed: ${String(e)}`;
      return;
    }
    if (!res.ok) {
      await res.body?.cancel();
      s.lastError = `master fetch ${res.status}`;
      this.log(s.lastError);
      return; // stays stale; retried next tick
    }
    const text = await readText(res);
    s.masterStale = false;

    if (!isMasterPlaylist(text)) {
      // Stream returned a media playlist directly: relay it as a single rendition.
      this.upsertRendition("video|single", "v0", "video", 0, url, []);
      this.deactivateExcept(new Set(["video|single"]));
      return;
    }

    let master: MasterPlaylist;
    try {
      master = parseMasterPlaylist(text);
    } catch (e) {
      s.lastError = `master parse failed: ${String(e)}`;
      s.masterStale = true;
      return;
    }
    s.masterVersion = master.version;
    s.masterIndependentSegments = master.independentSegments;
    s.masterExtraMedia = [];
    const seen = new Set<string>();
    let order = 0;
    for (const m of master.media) {
      const uri = getAttr(m, "URI");
      const type = getAttr(m, "TYPE");
      if (!uri) {
        // e.g. CLOSED-CAPTIONS, or audio muxed into the video: pass through.
        s.masterExtraMedia.push(m);
        continue;
      }
      if (type !== "AUDIO") continue; // subtitles etc. are not relayed in the MVP
      const group = getAttr(m, "GROUP-ID") ?? "audio";
      const name = getAttr(m, "NAME") ?? String(order);
      const identity = `audio|${group}|${name}`;
      seen.add(identity);
      this.upsertRendition(identity, `a-${slug(group)}-${slug(name)}`, "audio", order++, new URL(uri, url).toString(), removeAttr(m, "URI"));
    }
    for (const v of master.variants) {
      const bw = getAttr(v.attrs, "BANDWIDTH") ?? "0";
      const res = getAttr(v.attrs, "RESOLUTION");
      const identity = `video|${bw}|${res ?? ""}|${getAttr(v.attrs, "CODECS") ?? ""}`;
      seen.add(identity);
      const height = res?.split("x")[1];
      const base = height ? `v${height}p` : `v${Math.round(Number(bw) / 1000)}k`;
      this.upsertRendition(identity, base, "video", order++, new URL(v.uri, url).toString(), v.attrs);
    }
    this.deactivateExcept(seen);
  }

  private upsertRendition(
    identity: string,
    baseName: string,
    kind: "video" | "audio",
    order: number,
    sourceUrl: string,
    attrs: AttrList,
  ): void {
    const s = this.state;
    let name = s.names[identity];
    if (!name) {
      name = baseName;
      for (let i = 2; s.renditions[name]; i++) name = `${baseName}-${i}`;
      s.names[identity] = name;
    }
    const existing = s.renditions[name];
    if (existing) {
      existing.sourceUrl = sourceUrl;
      existing.attrs = attrs;
      existing.order = order;
      if (!existing.active) {
        existing.active = true;
        existing.pendingDiscontinuity = existing.window.length > 0;
      }
      return;
    }
    s.renditions[name] = {
      name,
      kind,
      identity,
      order,
      sourceUrl,
      attrs,
      active: true,
      lastSourceSeq: null,
      nextSeq: null,
      pendingDiscontinuity: false,
      discontinuitySequence: 0,
      targetDuration: 0,
      independentSegments: false,
      window: [],
      maps: {},
      mapCounter: 0,
      sourceEnded: false,
      ended: false,
      lastPlaylistWriteAt: null,
      lastSegmentAt: null,
      errors: 0,
    };
    this.log(`rendition added: ${name} (${identity})`);
  }

  private deactivateExcept(seen: Set<string>): void {
    for (const r of Object.values(this.state.renditions)) {
      if (!seen.has(r.identity) && r.active) {
        r.active = false;
        this.log(`rendition removed from master: ${r.name}`);
      }
    }
  }

  private async maybeWriteMaster(): Promise<void> {
    const s = this.state;
    const active = Object.values(s.renditions)
      .filter((r) => r.active)
      .sort((a, b) => a.order - b.order);
    if (active.length === 0) return;
    // Never point players at a rendition playlist that does not exist yet.
    if (active.some((r) => r.lastPlaylistWriteAt === null)) return;
    const master: MasterPlaylist = {
      independentSegments: s.masterIndependentSegments,
      media: [
        ...active
          .filter((r) => r.kind === "audio")
          .map((r): AttrList => [...r.attrs, ["URI", `"${r.name}/index.m3u8"`]]),
        ...s.masterExtraMedia,
      ],
      variants: active.filter((r) => r.kind === "video").map((r) => ({ attrs: r.attrs, uri: `${r.name}/index.m3u8` })),
      iframeVariants: [],
      headerTags: [],
    };
    if (s.masterVersion !== undefined) master.version = s.masterVersion;
    const text = writeMasterPlaylist(master);
    if (text === s.masterWritten) return;
    await this.deps.store.put(`${this.prefix}/master.m3u8`, text, {
      contentType: PLAYLIST_CONTENT_TYPE,
      cacheControl: PLAYLIST_CACHE_CONTROL,
    });
    s.masterWritten = text;
    this.log("master playlist written");
  }

  // -------------------------------------------------------------------------
  // Rendition playlists and segments
  // -------------------------------------------------------------------------

  private async pollRendition(r: RenditionState): Promise<number> {
    try {
      return await this.copyNewSegments(r);
    } catch (e) {
      r.errors++;
      r.lastError = e instanceof Error ? e.message : String(e);
      this.log(`${r.name}: ${r.lastError}`);
      return 0;
    }
  }

  private async copyNewSegments(r: RenditionState): Promise<number> {
    const W = this.cfg.windowSegments;
    const res = await this.deps.fetch(r.sourceUrl);
    if (res.status === 404) {
      await res.body?.cancel();
      this.state.masterStale = true;
      throw new Error("rendition playlist 404");
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`rendition playlist ${res.status}`);
    }
    const pl = parseMediaPlaylist(await readText(res));
    if (pl.version !== undefined) r.version = Math.max(r.version ?? 0, pl.version);
    r.independentSegments = r.independentSegments || pl.independentSegments;
    // EXT-X-TARGETDURATION must not change; only ever raise it.
    r.targetDuration = Math.max(r.targetDuration, pl.targetDuration);

    const src = pl.segments.map((seg, i) => ({ seg, seq: pl.mediaSequence + i }));
    const lastSrc = src.length > 0 ? src[src.length - 1]!.seq : null;
    let candidates: typeof src;
    if (r.lastSourceSeq === null) {
      candidates = src.slice(-W);
    } else if (lastSrc !== null && lastSrc < r.lastSourceSeq - W) {
      // Sequence went far backwards: Stream started a new sequence (reconnect).
      this.log(`${r.name}: source sequence reset ${r.lastSourceSeq} -> ${lastSrc}`);
      candidates = src.slice(-W);
      r.pendingDiscontinuity = r.window.length > 0;
    } else {
      // A small step backwards is a stale/cached playlist: nothing new.
      const after = r.lastSourceSeq;
      candidates = src.filter((c) => c.seq > after);
      if (candidates.length > 0 && candidates[0]!.seq > after + 1) {
        this.log(`${r.name}: gap ${after} -> ${candidates[0]!.seq}`);
        r.pendingDiscontinuity = true;
      }
    }

    let copied = 0;
    for (const c of candidates) {
      try {
        if (await this.copySegment(r, c.seg, c.seq)) copied++;
      } catch (e) {
        if (e instanceof RetryLater) {
          r.lastError = e.message;
          break; // keep order: retry this segment next tick
        }
        throw e;
      }
    }

    if (pl.endList && lastSrc !== null && r.lastSourceSeq === lastSrc) r.sourceEnded = true;
    if (pl.endList && lastSrc === null) r.sourceEnded = true;

    if (copied > 0) {
      while (r.window.length > W) {
        const dropped = r.window.shift()!;
        // RFC 8216 §6.2.2: removing an EXT-X-DISCONTINUITY bumps the discontinuity sequence.
        if (dropped.discontinuity) r.discontinuitySequence++;
      }
      await this.writeRenditionPlaylist(r);
    }
    return copied;
  }

  /** Returns true if the segment was stored, false if it was skipped as missing. */
  private async copySegment(r: RenditionState, seg: MediaSegment, sourceSeq: number): Promise<boolean> {
    if (seg.key) throw new Error("source segments are encrypted; not supported");
    let mapName: string | undefined;
    if (seg.map) {
      if (seg.mapKey) throw new Error("source init section is encrypted; not supported");
      const id = `${seg.map.uri}|${seg.map.byterange ?? ""}`;
      mapName = r.maps[id];
      if (!mapName) {
        const initRes = await this.deps.fetch(new URL(seg.map.uri, r.sourceUrl).toString(), {
          headers: rangeHeader(seg.map.byterange),
        });
        if (!initRes.ok) {
          await initRes.body?.cancel();
          throw new RetryLater(`init fetch ${initRes.status}`);
        }
        const initBytes = await initRes.arrayBuffer();
        mapName = `init-${r.mapCounter}.mp4`;
        // Init sections are stored clear: our playlists declare EXT-X-MAP outside
        // any EXT-X-KEY scope (RFC 8216 §4.3.2.4–4.3.2.5).
        await this.deps.store.put(`${this.prefix}/${r.name}/${mapName}`, initBytes, {
          contentType: "video/mp4",
          cacheControl: SEGMENT_CACHE_CONTROL,
        });
        r.mapCounter++;
        r.maps[id] = mapName;
      }
    }

    const segRes = await this.deps.fetch(new URL(seg.uri, r.sourceUrl).toString(), {
      headers: rangeHeader(seg.byterange),
    });
    if (segRes.status === 404 || segRes.status === 410) {
      // Fell out of Stream's window before we got it: skip, mark the gap.
      await segRes.body?.cancel();
      r.lastSourceSeq = sourceSeq;
      r.pendingDiscontinuity = true;
      this.log(`${r.name}: segment ${sourceSeq} gone (${segRes.status})`);
      return false;
    }
    if (!segRes.ok) {
      await segRes.body?.cancel();
      throw new RetryLater(`segment ${sourceSeq} fetch ${segRes.status}`);
    }
    const bytes = new Uint8Array(await segRes.arrayBuffer());
    const seq = r.nextSeq ?? sourceSeq;
    const ext = segmentExtension(seg.uri, bytes, seg.map !== undefined);
    const uri = `${seq}.${ext}`;
    const encrypted = await encryptSegment(this.deps.segmentKey, ivForSequence(seq), bytes);
    await this.deps.store.put(`${this.prefix}/${r.name}/${uri}`, encrypted, {
      contentType: contentTypeForKey(uri),
      cacheControl: SEGMENT_CACHE_CONTROL,
    });

    const entry: WindowEntry = {
      seq,
      uri,
      duration: seg.duration,
      durationRaw: seg.durationRaw,
      title: seg.title,
      discontinuity: seg.discontinuity || r.pendingDiscontinuity,
      sourceSeq,
    };
    if (seg.programDateTime) entry.programDateTime = seg.programDateTime;
    if (mapName) entry.map = mapName;
    r.window.push(entry);
    r.targetDuration = Math.max(r.targetDuration, Math.round(seg.duration));
    r.nextSeq = seq + 1;
    r.lastSourceSeq = sourceSeq;
    r.pendingDiscontinuity = false;
    r.lastSegmentAt = this.deps.now();
    return true;
  }

  private buildPlaylist(r: RenditionState): MediaPlaylist {
    const key: KeyTag = { attrs: [["METHOD", "AES-128"], ["URI", `"${this.cfg.keyUri}"`]] };
    const segments: MediaSegment[] = r.window.map((e) => {
      const seg: MediaSegment = {
        uri: e.uri,
        duration: e.duration,
        durationRaw: e.durationRaw,
        title: e.title,
        discontinuity: e.discontinuity,
        key,
        extraTags: [],
      };
      if (e.programDateTime) seg.programDateTime = e.programDateTime;
      if (e.map) seg.map = { uri: e.map }; // mapKey undefined: init section is clear
      return seg;
    });
    const pl: MediaPlaylist = {
      targetDuration: r.targetDuration,
      mediaSequence: r.window[0]?.seq ?? 0,
      discontinuitySequence: r.discontinuitySequence,
      independentSegments: r.independentSegments,
      endList: r.ended,
      headerTags: [],
      segments,
    };
    if (r.version !== undefined) pl.version = r.version;
    return pl;
  }

  private async writeRenditionPlaylist(r: RenditionState): Promise<void> {
    if (r.window.length === 0) return;
    await this.deps.store.put(`${this.prefix}/${r.name}/index.m3u8`, writeMediaPlaylist(this.buildPlaylist(r)), {
      contentType: PLAYLIST_CONTENT_TYPE,
      cacheControl: PLAYLIST_CACHE_CONTROL,
    });
    r.lastPlaylistWriteAt = this.deps.now();
  }

  private async finish(): Promise<void> {
    const s = this.state;
    for (const r of Object.values(s.renditions)) {
      if (r.ended || r.window.length === 0) continue;
      r.ended = true;
      await this.writeRenditionPlaylist(r);
    }
    s.status = "ended";
    this.log("ended");
  }

  /** Health summary for GET /status/<streamId>. */
  status(): RelayStatusReport {
    const s = this.state;
    const now = this.deps.now();
    return {
      streamId: s.streamId,
      status: s.status,
      startedAt: s.startedAt,
      masterFetchedAt: s.masterFetchedAt,
      masterWritten: s.masterWritten !== null,
      lastError: s.lastError ?? null,
      renditions: Object.values(s.renditions)
        .sort((a, b) => a.order - b.order)
        .map((r) => ({
          name: r.name,
          kind: r.kind,
          active: r.active,
          ended: r.ended,
          lastPlaylistWriteAt: r.lastPlaylistWriteAt,
          playlistAgeMs: r.lastPlaylistWriteAt === null ? null : now - r.lastPlaylistWriteAt,
          mediaSequence: r.window[0]?.seq ?? null,
          lastSeq: r.window.at(-1)?.seq ?? null,
          lastSourceSeq: r.lastSourceSeq,
          windowSegments: r.window.length,
          errors: r.errors,
          lastError: r.lastError ?? null,
        })),
    };
  }
}

export interface RelayStatusReport {
  streamId: string;
  status: string;
  startedAt: number | null;
  masterFetchedAt: number | null;
  masterWritten: boolean;
  lastError: string | null;
  renditions: Array<{
    name: string;
    kind: string;
    active: boolean;
    ended: boolean;
    lastPlaylistWriteAt: number | null;
    playlistAgeMs: number | null;
    mediaSequence: number | null;
    lastSeq: number | null;
    lastSourceSeq: number | null;
    windowSegments: number;
    errors: number;
    lastError: string | null;
  }>;
}
