import { describe, expect, it } from "vitest";
import { decryptSegment, importSegmentKey, ivForSequence } from "../src/crypto/aes";
import { getAttr } from "../src/hls/attrs";
import { parseMasterPlaylist, parseMediaPlaylist } from "../src/hls/playlist";
import { type RelayConfig, RelayEngine, SEGMENT_CACHE_CONTROL } from "../src/relay/engine";
import { initialRelayState, type RelayState } from "../src/relay/state";
import { MemoryObjectStore } from "../src/storage/memory";
import { MockStreamOrigin } from "./helpers/mock-origin";

const RAW_KEY = new Uint8Array([...Array(16).keys()]);
const P = "live/input123";

interface Harness {
  origin: MockStreamOrigin;
  store: MemoryObjectStore;
  engine: RelayEngine;
  clock: { now: number };
  tick: () => Promise<number | null>;
  media: (rendition: string) => ReturnType<typeof parseMediaPlaylist>;
  rebuild: () => Promise<void>;
}

async function harness(
  origin = new MockStreamOrigin(),
  cfg: Partial<RelayConfig> = {},
  state: RelayState = initialRelayState(origin.inputId),
): Promise<Harness> {
  const store = new MemoryObjectStore();
  const clock = { now: 1_000_000 };
  const key = await importSegmentKey(RAW_KEY);
  const config: RelayConfig = {
    windowSegments: 3,
    keyUri: `/keys/${origin.inputId}`,
    masterRefreshMs: 60_000,
    disconnectGraceMs: 0,
    ...cfg,
  };
  const make = (s: RelayState) =>
    new RelayEngine(s, config, {
      fetch: (u, i) => origin.fetch(u, i),
      store,
      now: () => clock.now,
      manifestUrl: async () => origin.masterUrl,
      segmentKey: key,
    });
  const h: Harness = {
    origin,
    store,
    clock,
    engine: make(state),
    async tick() {
      clock.now += 2000;
      return (await h.engine.tick()).nextDelayMs;
    },
    media(rendition) {
      const text = store.text(`${P}/${rendition}/index.m3u8`);
      if (!text) throw new Error(`no playlist for ${rendition}`);
      return parseMediaPlaylist(text);
    },
    async rebuild() {
      // Simulates DO eviction: state survives only via JSON storage.
      h.engine = make(JSON.parse(JSON.stringify(h.engine.state)));
    },
  };
  return h;
}

async function decryptStored(store: MemoryObjectStore, key: string, seq: number): Promise<Uint8Array> {
  const obj = store.objects.get(key);
  if (!obj) throw new Error(`missing ${key}`);
  const k = await importSegmentKey(RAW_KEY);
  return new Uint8Array(await decryptSegment(k, ivForSequence(seq), obj.bytes as Uint8Array<ArrayBuffer>));
}

describe("relay engine", () => {
  it("copies segments, then playlists, then the master", async () => {
    const h = await harness();
    h.origin.advance(2); // seq 100, 101
    h.engine.start();
    await h.tick();

    const puts = h.store.log.filter((l) => l.op === "put").map((l) => l.key);
    // Every playlist write comes after every segment it references.
    for (const r of ["a-group-audio-original", "v720p", "v360p"]) {
      const plIdx = puts.indexOf(`${P}/${r}/index.m3u8`);
      expect(plIdx).toBeGreaterThan(-1);
      for (const seg of h.media(r).segments) {
        const segIdx = puts.indexOf(`${P}/${r}/${seg.uri}`);
        expect(segIdx).toBeGreaterThan(-1);
        expect(segIdx).toBeLessThan(plIdx);
        expect(puts.indexOf(`${P}/${r}/${seg.map!.uri}`)).toBeLessThan(plIdx);
      }
    }
    // Master last, after every rendition playlist.
    expect(puts.at(-1)).toBe(`${P}/master.m3u8`);

    const master = parseMasterPlaylist(h.store.text(`${P}/master.m3u8`)!);
    expect(master.variants.map((v) => v.uri)).toEqual(["v720p/index.m3u8", "v360p/index.m3u8"]);
    expect(getAttr(master.variants[0]!.attrs, "BANDWIDTH")).toBe("2418000");
    expect(getAttr(master.variants[0]!.attrs, "AUDIO")).toBe("group_audio");
    expect(getAttr(master.media[0]!, "URI")).toBe("a-group-audio-original/index.m3u8");
    expect(h.store.objects.get(`${P}/master.m3u8`)!.opts.cacheControl).toBe("no-cache");

    const pl = h.media("v720p");
    expect(pl.mediaSequence).toBe(100);
    expect(pl.segments.map((s) => s.uri)).toEqual(["100.m4s", "101.m4s"]);
    expect(getAttr(pl.segments[0]!.key!.attrs, "URI")).toBe("/keys/input123");
    expect(getAttr(pl.segments[0]!.key!.attrs, "IV")).toBeUndefined();
    expect(pl.segments[0]!.map).toEqual({ uri: "init-0.mp4" });
    expect(pl.segments[0]!.mapKey).toBeUndefined(); // init section is in the clear
    expect(pl.segments[1]!.programDateTime).toBe(new Date(h.origin.epochMs + 101 * 4000).toISOString());
    expect(pl.version).toBe(6);

    const segObj = h.store.objects.get(`${P}/v720p/100.m4s`)!;
    expect(segObj.opts.cacheControl).toBe(SEGMENT_CACHE_CONTROL);
    expect(await decryptStored(h.store, `${P}/v720p/101.m4s`, 101)).toEqual(
      h.origin.segmentBytes("r1074573602", 101),
    );
    // Init section stored in the clear.
    expect(h.store.objects.get(`${P}/v720p/init-0.mp4`)!.bytes).toEqual(h.origin.initBytes("r1074573602"));
  });

  it("slides the window and keeps sequence numbers contiguous", async () => {
    const h = await harness();
    h.origin.advance(1);
    h.engine.start();
    await h.tick();
    for (let i = 0; i < 5; i++) {
      h.origin.advance(1);
      await h.tick();
    }
    const pl = h.media("v360p");
    expect(pl.segments).toHaveLength(3); // windowSegments
    expect(pl.mediaSequence).toBe(103);
    expect(pl.segments.map((s) => s.uri)).toEqual(["103.m4s", "104.m4s", "105.m4s"]);
    expect(pl.segments.some((s) => s.discontinuity)).toBe(false);
    expect(pl.endList).toBe(false);
    // Each segment fetched exactly once from Stream.
    expect(h.origin.countRequests((p) => p.endsWith("seg_103_r1074573604.m4s"))).toBe(1);
    // Init copied once.
    expect(h.origin.countRequests((p) => p.includes("init_r1074573604"))).toBe(1);
    expect(await decryptStored(h.store, `${P}/v360p/105.m4s`, 105)).toEqual(
      h.origin.segmentBytes("r1074573604", 105),
    );
  });

  it("writes nothing new when the source has not advanced", async () => {
    const h = await harness();
    h.origin.advance(2);
    h.engine.start();
    await h.tick();
    const before = h.store.log.length;
    await h.tick();
    expect(h.store.log.length).toBe(before);
  });

  it("appends ENDLIST when the source ends and stops ticking", async () => {
    const h = await harness();
    h.origin.advance(2);
    h.engine.start();
    await h.tick();
    h.origin.advance(1);
    h.origin.ended = true;
    expect(await h.tick()).toBeNull();
    const pl = h.media("v720p");
    expect(pl.endList).toBe(true);
    expect(pl.segments.at(-1)!.uri).toBe("102.m4s");
    expect(h.engine.state.status).toBe("ended");
    expect(h.media("a-group-audio-original").endList).toBe(true);
  });

  it("appends ENDLIST after a stop request once no new segments arrive", async () => {
    const h = await harness(undefined, { disconnectGraceMs: 5000 });
    h.origin.advance(2);
    h.engine.start();
    await h.tick();
    h.engine.requestStop();
    h.origin.advance(1); // trailing segment published after disconnect
    expect(await h.tick()).not.toBeNull(); // grace not over
    expect(h.media("v720p").segments.at(-1)!.uri).toBe("102.m4s");
    expect(await h.tick()).not.toBeNull(); // 4 s elapsed < 5 s grace
    expect(await h.tick()).toBeNull();
    expect(h.media("v720p").endList).toBe(true);
  });

  it("resumes a stopping relay on reconnect within the grace period", async () => {
    const h = await harness(undefined, { disconnectGraceMs: 60_000 });
    h.origin.advance(1);
    h.engine.start();
    await h.tick();
    h.engine.requestStop();
    await h.tick();
    h.engine.start();
    expect(h.engine.state.status).toBe("running");
  });

  it("inserts a discontinuity when the relay misses segments (gap)", async () => {
    const h = await harness(undefined, { windowSegments: 6 });
    h.origin.advance(2); // 100, 101
    h.engine.start();
    await h.tick();
    h.origin.advance(6); // 102..107; Stream's window (4) now holds 104..107
    await h.rebuild(); // and the DO was evicted meanwhile
    await h.tick();
    const pl = h.media("v720p");
    // Our numbering stays contiguous even though the source jumped 101 -> 104.
    expect(pl.mediaSequence).toBe(100);
    expect(pl.segments.map((s) => [s.uri, s.discontinuity])).toEqual([
      ["100.m4s", false],
      ["101.m4s", false],
      ["102.m4s", true],
      ["103.m4s", false],
      ["104.m4s", false],
      ["105.m4s", false],
    ]);
    expect(h.engine.state.renditions.v720p!.window.map((e) => e.sourceSeq)).toEqual([100, 101, 104, 105, 106, 107]);
    expect(await decryptStored(h.store, `${P}/v720p/102.m4s`, 102)).toEqual(
      h.origin.segmentBytes("r1074573602", 104),
    );
  });

  it("treats a source sequence reset (streamer reconnect) as a discontinuity", async () => {
    const h = await harness(new MockStreamOrigin({ fmp4: false }));
    h.origin.advance(3); // 100..102
    h.engine.start();
    await h.tick();
    h.origin.restartBroadcast(0, 1);
    await h.tick();
    const pl = h.media("v720p");
    expect(pl.segments.map((s) => [s.uri, s.discontinuity])).toEqual([
      ["101.ts", false],
      ["102.ts", false],
      ["103.ts", true],
    ]);
    expect(await decryptStored(h.store, `${P}/v720p/103.ts`, 103)).toEqual(h.origin.segmentBytes("r1074573602", 0));
  });

  it("carries source discontinuities and bumps EXT-X-DISCONTINUITY-SEQUENCE when they slide out", async () => {
    const h = await harness();
    h.origin.sourceDiscontinuities.add(101);
    h.origin.advance(1);
    h.engine.start();
    await h.tick();
    h.origin.initVersion = 1; // new init section after the discontinuity
    h.origin.advance(1);
    await h.tick();
    let pl = h.media("v720p");
    expect(pl.segments.map((s) => [s.uri, s.discontinuity, s.map?.uri])).toEqual([
      ["100.m4s", false, "init-0.mp4"],
      ["101.m4s", true, "init-1.mp4"],
    ]);
    // The second EXT-X-MAP is declared clear even though a key is in effect.
    const text = h.store.text(`${P}/v720p/index.m3u8`)!;
    expect(text).toContain('#EXT-X-DISCONTINUITY\n#EXT-X-KEY:METHOD=NONE\n#EXT-X-MAP:URI="init-1.mp4"\n#EXT-X-KEY:METHOD=AES-128');
    expect(pl.discontinuitySequence).toBe(0);
    for (let i = 0; i < 3; i++) {
      h.origin.advance(1);
      await h.tick();
    }
    pl = h.media("v720p");
    expect(pl.mediaSequence).toBe(102);
    expect(pl.discontinuitySequence).toBe(1);
    expect(pl.segments.every((s) => s.map?.uri === "init-1.mp4")).toBe(true);
  });

  it("re-reads the master on a 404 and follows rendition set changes", async () => {
    const h = await harness();
    h.origin.advance(1);
    h.engine.start();
    await h.tick();
    const masterReads = () => h.origin.countRequests((p) => p.endsWith("/video.m3u8"));
    expect(masterReads()).toBe(1);

    // Stream drops the 360p rendition.
    h.origin.renditions = h.origin.renditions.filter((r) => r.id !== "r1074573604");
    h.origin.advance(1);
    await h.tick();
    expect(masterReads()).toBe(2);
    const master = parseMasterPlaylist(h.store.text(`${P}/master.m3u8`)!);
    expect(master.variants.map((v) => v.uri)).toEqual(["v720p/index.m3u8"]);
    expect(h.engine.state.renditions.v360p!.active).toBe(false);

    // Without 404s, no extra master reads until the 60 s refresh.
    h.origin.advance(1);
    await h.tick();
    expect(masterReads()).toBe(2);
    h.clock.now += 60_000;
    await h.tick();
    expect(masterReads()).toBe(3);
  });

  it("retries a segment that fails with a 5xx without skipping it", async () => {
    const h = await harness();
    h.origin.advance(1);
    h.engine.start();
    await h.tick();
    h.origin.advance(2);
    const realFetch = h.origin.fetch;
    let failed = false;
    h.origin.fetch = async (input, init) => {
      const url = String(input);
      if (!failed && url.endsWith("seg_101_r1074573602.m4s")) {
        failed = true;
        return new Response("boom", { status: 503 });
      }
      return realFetch(input, init);
    };
    await h.tick();
    expect(h.media("v720p").segments.map((s) => s.uri)).toEqual(["100.m4s"]);
    await h.tick();
    const pl = h.media("v720p");
    expect(pl.segments.map((s) => [s.uri, s.discontinuity])).toEqual([
      ["100.m4s", false],
      ["101.m4s", false],
      ["102.m4s", false],
    ]);
  });

  it("starts a new broadcast after an ended one with a discontinuity and continuing numbers", async () => {
    const h = await harness();
    h.origin.advance(2);
    h.engine.start();
    await h.tick();
    h.origin.ended = true;
    await h.tick();
    expect(h.engine.state.status).toBe("ended");
    h.origin.restartBroadcast(0, 1);
    h.engine.start();
    await h.tick();
    const pl = h.media("v720p");
    expect(pl.endList).toBe(false);
    expect(pl.segments.map((s) => [s.uri, s.discontinuity])).toEqual([
      ["100.m4s", false],
      ["101.m4s", false],
      ["102.m4s", true],
    ]);
  });

  it("polls every half target duration, clamped to 1-2 s", async () => {
    const h = await harness(new MockStreamOrigin({ targetDuration: 2 }));
    h.origin.advance(1);
    h.engine.start();
    expect(await h.tick()).toBe(1000);
    const h6 = await harness(new MockStreamOrigin({ targetDuration: 6 }));
    h6.origin.advance(1);
    h6.engine.start();
    expect(await h6.tick()).toBe(2000);
  });

  it("waits for Stream when the manifest is not ready yet", async () => {
    const h = await harness();
    h.origin.missing.add(`/${h.origin.inputId}/manifest/video.m3u8`);
    h.engine.start();
    expect(await h.tick()).toBe(1000);
    expect(h.store.log).toHaveLength(0);
    h.origin.missing.clear();
    h.origin.advance(1);
    await h.tick();
    expect(h.store.text(`${P}/master.m3u8`)).toBeDefined();
  });
});
