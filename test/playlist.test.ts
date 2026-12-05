import { describe, expect, it } from "vitest";
import { getAttr, parseAttrs } from "../src/hls/attrs";
import {
  isMasterPlaylist,
  parseMasterPlaylist,
  parseMediaPlaylist,
  PlaylistParseError,
  writeMasterPlaylist,
  writeMediaPlaylist,
} from "../src/hls/playlist";
import { addQueryToPlaylistUris } from "../src/hls/rewrite";
import encryptedSource from "./fixtures/encrypted-source.m3u8?raw";
import mapChange from "./fixtures/fmp4-map-change.m3u8?raw";
import master from "./fixtures/stream-master.m3u8?raw";
import videoFmp4 from "./fixtures/stream-video-fmp4.m3u8?raw";
import tsDisc from "./fixtures/ts-discontinuity.m3u8?raw";

const norm = (s: string) => s.replace(/\r\n/g, "\n").trimEnd() + "\n";

describe("attribute lists", () => {
  it("keeps commas inside quoted strings", () => {
    const a = parseAttrs('BANDWIDTH=1,CODECS="avc1.4d401e,mp4a.40.2",RESOLUTION=640x360');
    expect(getAttr(a, "CODECS")).toBe("avc1.4d401e,mp4a.40.2");
    expect(getAttr(a, "RESOLUTION")).toBe("640x360");
    expect(a).toHaveLength(3);
  });
});

describe("master playlist", () => {
  it("parses variants and audio groups from a Stream-style master", () => {
    expect(isMasterPlaylist(master)).toBe(true);
    const pl = parseMasterPlaylist(master);
    expect(pl.version).toBe(6);
    expect(pl.independentSegments).toBe(true);
    expect(pl.variants).toHaveLength(4);
    expect(pl.media).toHaveLength(1);
    const audio = pl.media[0]!;
    expect(getAttr(audio, "TYPE")).toBe("AUDIO");
    expect(getAttr(audio, "GROUP-ID")).toBe("group_audio");
    expect(getAttr(audio, "URI")).toBe("stream_t1a2b3c4d5e6f_r1074573593.m3u8?audio=1");
    const v = pl.variants[1]!;
    expect(getAttr(v.attrs, "BANDWIDTH")).toBe("2418000");
    expect(getAttr(v.attrs, "RESOLUTION")).toBe("1280x720");
    expect(getAttr(v.attrs, "CODECS")).toBe("avc1.4d401f,mp4a.40.2");
    expect(getAttr(v.attrs, "AUDIO")).toBe("group_audio");
    expect(v.uri).toBe("stream_t1a2b3c4d5e6f_r1074573602.m3u8");
  });

  it("round-trips byte-for-byte", () => {
    expect(writeMasterPlaylist(parseMasterPlaylist(master))).toBe(norm(master));
  });
});

describe("media playlist", () => {
  it("parses fMP4 with EXT-X-MAP and program date time", () => {
    expect(isMasterPlaylist(videoFmp4)).toBe(false);
    const pl = parseMediaPlaylist(videoFmp4);
    expect(pl.targetDuration).toBe(4);
    expect(pl.mediaSequence).toBe(1520);
    expect(pl.segments).toHaveLength(4);
    expect(pl.segments.every((s) => s.map?.uri === "init_r1074573602.mp4")).toBe(true);
    expect(pl.segments[3]!.durationRaw).toBe("3.967");
    expect(pl.segments[1]!.programDateTime).toBe("2026-12-05T18:00:04.000Z");
  });

  it("round-trips fMP4 byte-for-byte", () => {
    expect(writeMediaPlaylist(parseMediaPlaylist(videoFmp4))).toBe(norm(videoFmp4));
  });

  it("round-trips TS with discontinuities byte-for-byte", () => {
    const pl = parseMediaPlaylist(tsDisc);
    expect(pl.discontinuitySequence).toBe(2);
    expect(pl.segments.map((s) => s.discontinuity)).toEqual([false, false, true, false]);
    expect(pl.segments[3]!.title).toBe("live title");
    expect(pl.segments[0]!.uri).toBe("https://cdn.example.com/live/a/segment301.ts");
    expect(writeMediaPlaylist(pl)).toBe(norm(tsDisc));
  });

  it("round-trips a MAP change with BYTERANGE after a discontinuity", () => {
    const pl = parseMediaPlaylist(mapChange);
    expect(pl.endList).toBe(true);
    expect(pl.segments[2]!.map).toEqual({ uri: "init-b.mp4", byterange: "720@0" });
    expect(pl.segments[1]!.map).toEqual({ uri: "init-a.mp4" });
    expect(writeMediaPlaylist(pl)).toBe(norm(mapChange));
  });

  it("tracks which key applies to the init section (RFC 8216 §4.3.2.4/§4.3.2.5)", () => {
    const pl = parseMediaPlaylist(encryptedSource);
    const [a, b] = pl.segments;
    // KEY(with IV) precedes MAP, so the init section is encrypted with it.
    expect(getAttr(a!.mapKey!.attrs, "IV")).toBe("0x00000000000000000000000000000001");
    expect(getAttr(a!.key!.attrs, "IV")).toBeUndefined();
    expect(b!.key).toBeUndefined(); // METHOD=NONE
    expect(writeMediaPlaylist(pl)).toBe(norm(encryptedSource));
  });

  it("emits METHOD=NONE before a clear init section declared while a key is in effect", () => {
    const pl = parseMediaPlaylist(mapChange);
    const key = { attrs: parseAttrs('METHOD=AES-128,URI="/keys/s1"') };
    pl.segments = pl.segments.map((s) => ({ ...s, key, mapKey: undefined }));
    const text = writeMediaPlaylist(pl);
    const ls = text.trim().split("\n");
    // First MAP comes before any key: clear by position.
    expect(ls.indexOf('#EXT-X-MAP:URI="init-a.mp4"')).toBeLessThan(
      ls.indexOf('#EXT-X-KEY:METHOD=AES-128,URI="/keys/s1"'),
    );
    // Second MAP: NONE, MAP, then the key again.
    const mapB = ls.indexOf('#EXT-X-MAP:URI="init-b.mp4",BYTERANGE="720@0"');
    expect(ls[mapB - 1]).toBe("#EXT-X-KEY:METHOD=NONE");
    expect(ls[mapB + 1]).toBe('#EXT-X-KEY:METHOD=AES-128,URI="/keys/s1"');
    // Re-parsing gives the same semantics.
    const re = parseMediaPlaylist(text);
    expect(re.segments.every((s) => s.mapKey === undefined)).toBe(true);
    expect(re.segments.every((s) => getAttr(s.key!.attrs, "METHOD") === "AES-128")).toBe(true);
  });

  it("raises EXT-X-VERSION to what the features require", () => {
    const pl = parseMediaPlaylist(videoFmp4);
    pl.version = 3;
    expect(writeMediaPlaylist(pl)).toContain("#EXT-X-VERSION:6");
  });

  it("drops LL-HLS tags", () => {
    const pl = parseMediaPlaylist(
      "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES\n#EXTINF:4.0,\na.ts\n#EXT-X-PART:DURATION=1.0,URI=\"p.ts\"\n",
    );
    expect(pl.headerTags).toEqual([]);
    expect(pl.segments).toHaveLength(1);
  });

  it("rejects malformed playlists", () => {
    expect(() => parseMediaPlaylist("#EXTINF:4,\na.ts")).toThrow(PlaylistParseError);
    expect(() => parseMediaPlaylist("#EXTM3U\n#EXTINF:4,\na.ts")).toThrow(/TARGETDURATION/);
  });
});

describe("playlist URI rewriting", () => {
  it("adds ?t= to URI lines and URI attributes", () => {
    const text =
      '#EXTM3U\n#EXT-X-MAP:URI="init-0.mp4"\n#EXT-X-KEY:METHOD=AES-128,URI="/keys/s1"\n#EXTINF:4.0,\n12.m4s\n';
    const out = addQueryToPlaylistUris(text, "t", "a.b+c");
    expect(out).toContain('URI="init-0.mp4?t=a.b%2Bc"');
    expect(out).toContain('URI="/keys/s1?t=a.b%2Bc"');
    expect(out).toContain("\n12.m4s?t=a.b%2Bc\n");
    expect(addQueryToPlaylistUris("x.m3u8?a=1", "t", "z")).toBe("x.m3u8?a=1&t=z");
  });
});
