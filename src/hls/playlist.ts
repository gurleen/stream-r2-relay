/**
 * Minimal, strict-enough HLS playlist parser and writer (RFC 8216).
 *
 * Scope: what the relay needs. Master playlists (EXT-X-STREAM-INF,
 * EXT-X-MEDIA, EXT-X-I-FRAME-STREAM-INF) and media playlists with
 * EXTINF, EXT-X-DISCONTINUITY, EXT-X-PROGRAM-DATE-TIME, EXT-X-MAP,
 * EXT-X-KEY, EXT-X-BYTERANGE, EXT-X-GAP and EXT-X-ENDLIST.
 * Low-latency HLS tags (EXT-X-PART and friends) are dropped: LL-HLS is out of
 * scope for this relay.
 */
import { type AttrList, formatAttrs, getAttr, parseAttrs } from "./attrs";

export interface MapTag {
  uri: string;
  /** Raw BYTERANGE attribute value (unquoted), if any. */
  byterange?: string;
}

export interface KeyTag {
  attrs: AttrList;
}

export interface MediaSegment {
  uri: string;
  duration: number;
  /** EXTINF duration exactly as written in the source (e.g. "4.000"). */
  durationRaw: string;
  title: string;
  discontinuity: boolean;
  programDateTime?: string;
  byterange?: string;
  gap?: boolean;
  /** EXT-X-MAP in effect for this segment. */
  map?: MapTag;
  /**
   * EXT-X-KEY in effect where `map`'s EXT-X-MAP tag appeared. Per RFC 8216
   * §4.3.2.4 an EXT-X-KEY applies to every Media Initialization Section
   * declared by an EXT-X-MAP between it and the next EXT-X-KEY, so this is the
   * key the init section is encrypted with (undefined = clear).
   */
  mapKey?: KeyTag;
  /** EXT-X-KEY in effect for this segment (undefined = clear). */
  key?: KeyTag;
  /** Unrecognised tags that preceded this segment, verbatim. */
  extraTags: string[];
}

export interface MediaPlaylist {
  version?: number;
  targetDuration: number;
  mediaSequence: number;
  discontinuitySequence: number;
  playlistType?: string;
  independentSegments: boolean;
  endList: boolean;
  /** Unrecognised header tags, verbatim. */
  headerTags: string[];
  segments: MediaSegment[];
}

export interface Variant {
  attrs: AttrList;
  uri: string;
}

export interface MasterPlaylist {
  version?: number;
  independentSegments: boolean;
  /** EXT-X-MEDIA tags, in order. */
  media: AttrList[];
  variants: Variant[];
  iframeVariants: AttrList[];
  /** Unrecognised tags (EXT-X-SESSION-DATA, EXT-X-START, ...), verbatim. */
  headerTags: string[];
}

export class PlaylistParseError extends Error {}

const LL_HLS_TAGS = new Set([
  "#EXT-X-PART",
  "#EXT-X-PART-INF",
  "#EXT-X-PRELOAD-HINT",
  "#EXT-X-SERVER-CONTROL",
  "#EXT-X-RENDITION-REPORT",
  "#EXT-X-SKIP",
]);

function lines(text: string): string[] {
  return text
    .replace(/^﻿/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function splitTag(line: string): [name: string, value: string] {
  const colon = line.indexOf(":");
  return colon === -1 ? [line, ""] : [line.slice(0, colon), line.slice(colon + 1)];
}

function checkHeader(ls: string[]): void {
  if (ls[0] !== "#EXTM3U") throw new PlaylistParseError("missing #EXTM3U header");
}

export function isMasterPlaylist(text: string): boolean {
  return /^#EXT-X-STREAM-INF:/m.test(text);
}

export function parseMasterPlaylist(text: string): MasterPlaylist {
  const ls = lines(text);
  checkHeader(ls);
  const pl: MasterPlaylist = {
    independentSegments: false,
    media: [],
    variants: [],
    iframeVariants: [],
    headerTags: [],
  };
  let pendingStreamInf: AttrList | null = null;
  for (let i = 1; i < ls.length; i++) {
    const line = ls[i]!;
    if (!line.startsWith("#")) {
      if (!pendingStreamInf) throw new PlaylistParseError(`URI without EXT-X-STREAM-INF: ${line}`);
      pl.variants.push({ attrs: pendingStreamInf, uri: line });
      pendingStreamInf = null;
      continue;
    }
    if (!line.startsWith("#EXT")) continue; // comment
    const [name, value] = splitTag(line);
    switch (name) {
      case "#EXT-X-VERSION":
        pl.version = Number.parseInt(value, 10);
        break;
      case "#EXT-X-INDEPENDENT-SEGMENTS":
        pl.independentSegments = true;
        break;
      case "#EXT-X-MEDIA":
        pl.media.push(parseAttrs(value));
        break;
      case "#EXT-X-STREAM-INF":
        pendingStreamInf = parseAttrs(value);
        break;
      case "#EXT-X-I-FRAME-STREAM-INF":
        pl.iframeVariants.push(parseAttrs(value));
        break;
      default:
        pl.headerTags.push(line);
    }
  }
  if (pendingStreamInf) throw new PlaylistParseError("EXT-X-STREAM-INF without URI");
  return pl;
}

export function writeMasterPlaylist(pl: MasterPlaylist): string {
  const out = ["#EXTM3U"];
  if (pl.version !== undefined) out.push(`#EXT-X-VERSION:${pl.version}`);
  if (pl.independentSegments) out.push("#EXT-X-INDEPENDENT-SEGMENTS");
  out.push(...pl.headerTags);
  for (const m of pl.media) out.push(`#EXT-X-MEDIA:${formatAttrs(m)}`);
  for (const v of pl.variants) {
    out.push(`#EXT-X-STREAM-INF:${formatAttrs(v.attrs)}`);
    out.push(v.uri);
  }
  for (const f of pl.iframeVariants) out.push(`#EXT-X-I-FRAME-STREAM-INF:${formatAttrs(f)}`);
  return out.join("\n") + "\n";
}

function keyOrNone(attrs: AttrList): KeyTag | undefined {
  return getAttr(attrs, "METHOD") === "NONE" ? undefined : { attrs };
}

export function parseMediaPlaylist(text: string): MediaPlaylist {
  const ls = lines(text);
  checkHeader(ls);
  const pl: MediaPlaylist = {
    targetDuration: 0,
    mediaSequence: 0,
    discontinuitySequence: 0,
    independentSegments: false,
    endList: false,
    headerTags: [],
    segments: [],
  };
  let sawTarget = false;
  let currentKey: KeyTag | undefined;
  let currentMap: MapTag | undefined;
  let currentMapKey: KeyTag | undefined;
  // Per-segment state, reset after each URI line.
  let pending: {
    duration?: number;
    durationRaw?: string;
    title: string;
    discontinuity: boolean;
    programDateTime?: string;
    byterange?: string;
    gap?: boolean;
    extraTags: string[];
    started: boolean;
  } = { title: "", discontinuity: false, extraTags: [], started: false };

  for (let i = 1; i < ls.length; i++) {
    const line = ls[i]!;
    if (!line.startsWith("#")) {
      if (pending.duration === undefined || pending.durationRaw === undefined) {
        throw new PlaylistParseError(`segment URI without EXTINF: ${line}`);
      }
      const seg: MediaSegment = {
        uri: line,
        duration: pending.duration,
        durationRaw: pending.durationRaw,
        title: pending.title,
        discontinuity: pending.discontinuity,
        extraTags: pending.extraTags,
      };
      if (pending.programDateTime) seg.programDateTime = pending.programDateTime;
      if (pending.byterange) seg.byterange = pending.byterange;
      if (pending.gap) seg.gap = true;
      if (currentMap) {
        seg.map = currentMap;
        if (currentMapKey) seg.mapKey = currentMapKey;
      }
      if (currentKey) seg.key = currentKey;
      pl.segments.push(seg);
      pending = { title: "", discontinuity: false, extraTags: [], started: false };
      continue;
    }
    if (!line.startsWith("#EXT")) continue; // comment
    const [name, value] = splitTag(line);
    if (LL_HLS_TAGS.has(name)) continue;
    switch (name) {
      case "#EXT-X-VERSION":
        pl.version = Number.parseInt(value, 10);
        break;
      case "#EXT-X-TARGETDURATION":
        pl.targetDuration = Number.parseInt(value, 10);
        sawTarget = true;
        break;
      case "#EXT-X-MEDIA-SEQUENCE":
        pl.mediaSequence = Number.parseInt(value, 10);
        break;
      case "#EXT-X-DISCONTINUITY-SEQUENCE":
        pl.discontinuitySequence = Number.parseInt(value, 10);
        break;
      case "#EXT-X-PLAYLIST-TYPE":
        pl.playlistType = value;
        break;
      case "#EXT-X-INDEPENDENT-SEGMENTS":
        pl.independentSegments = true;
        break;
      case "#EXT-X-ENDLIST":
        pl.endList = true;
        break;
      case "#EXTINF": {
        const comma = value.indexOf(",");
        const raw = (comma === -1 ? value : value.slice(0, comma)).trim();
        const d = Number.parseFloat(raw);
        if (!Number.isFinite(d)) throw new PlaylistParseError(`bad EXTINF: ${line}`);
        pending.duration = d;
        pending.durationRaw = raw;
        pending.title = comma === -1 ? "" : value.slice(comma + 1);
        pending.started = true;
        break;
      }
      case "#EXT-X-DISCONTINUITY":
        pending.discontinuity = true;
        pending.started = true;
        break;
      case "#EXT-X-PROGRAM-DATE-TIME":
        pending.programDateTime = value;
        pending.started = true;
        break;
      case "#EXT-X-BYTERANGE":
        pending.byterange = value;
        pending.started = true;
        break;
      case "#EXT-X-GAP":
        pending.gap = true;
        pending.started = true;
        break;
      case "#EXT-X-KEY":
        currentKey = keyOrNone(parseAttrs(value));
        break;
      case "#EXT-X-MAP": {
        const attrs = parseAttrs(value);
        const uri = getAttr(attrs, "URI");
        if (!uri) throw new PlaylistParseError(`EXT-X-MAP without URI: ${line}`);
        const map: MapTag = { uri };
        const br = getAttr(attrs, "BYTERANGE");
        if (br) map.byterange = br;
        currentMap = map;
        currentMapKey = currentKey;
        break;
      }
      default:
        if (pl.segments.length === 0 && !pending.started) pl.headerTags.push(line);
        else pending.extraTags.push(line);
    }
  }
  if (!sawTarget) throw new PlaylistParseError("missing #EXT-X-TARGETDURATION");
  return pl;
}

function keyString(k: KeyTag | undefined): string {
  return k ? formatAttrs(k.attrs) : "METHOD=NONE";
}

function mapString(m: MapTag | undefined): string {
  return m ? `${m.uri}|${m.byterange ?? ""}` : "";
}

/** Lowest EXT-X-VERSION the playlist's features require (RFC 8216 §7). */
export function requiredVersion(pl: MediaPlaylist): number {
  let v = 1;
  for (const s of pl.segments) {
    if (s.durationRaw.includes(".")) v = Math.max(v, 3);
    if (s.byterange || s.map?.byterange) v = Math.max(v, 4);
    for (const k of [s.key, s.mapKey]) {
      if (!k) continue;
      if (getAttr(k.attrs, "IV") !== undefined) v = Math.max(v, 2);
      if (getAttr(k.attrs, "KEYFORMAT") !== undefined) v = Math.max(v, 5);
    }
    if (s.map) v = Math.max(v, 6); // EXT-X-MAP outside I-frame-only playlists
  }
  return v;
}

/**
 * Serialises a media playlist. EXT-X-KEY and EXT-X-MAP tags are emitted only
 * where the key/map in effect changes. When a clear init section must be
 * declared while an encryption key is in effect, `#EXT-X-KEY:METHOD=NONE` is
 * emitted first so the key's scope does not cover the init section, and the
 * key is re-declared before the next segment.
 */
export function writeMediaPlaylist(pl: MediaPlaylist): string {
  const out = ["#EXTM3U"];
  const version = Math.max(pl.version ?? 1, requiredVersion(pl));
  if (version > 1 || pl.version !== undefined) out.push(`#EXT-X-VERSION:${version}`);
  out.push(`#EXT-X-TARGETDURATION:${pl.targetDuration}`);
  out.push(`#EXT-X-MEDIA-SEQUENCE:${pl.mediaSequence}`);
  if (pl.discontinuitySequence > 0) {
    out.push(`#EXT-X-DISCONTINUITY-SEQUENCE:${pl.discontinuitySequence}`);
  }
  if (pl.playlistType) out.push(`#EXT-X-PLAYLIST-TYPE:${pl.playlistType}`);
  if (pl.independentSegments) out.push("#EXT-X-INDEPENDENT-SEGMENTS");
  out.push(...pl.headerTags);

  let curKey = keyString(undefined);
  let curMap = mapString(undefined);
  const emitKey = (k: KeyTag | undefined) => {
    const s = keyString(k);
    if (s !== curKey) {
      out.push(`#EXT-X-KEY:${s}`);
      curKey = s;
    }
  };

  for (const s of pl.segments) {
    out.push(...s.extraTags);
    if (s.discontinuity) out.push("#EXT-X-DISCONTINUITY");
    const m = mapString(s.map);
    if (s.map && m !== curMap) {
      emitKey(s.mapKey);
      const attrs: AttrList = [["URI", `"${s.map.uri}"`]];
      if (s.map.byterange) attrs.push(["BYTERANGE", `"${s.map.byterange}"`]);
      out.push(`#EXT-X-MAP:${formatAttrs(attrs)}`);
      curMap = m;
    }
    emitKey(s.key);
    if (s.programDateTime) out.push(`#EXT-X-PROGRAM-DATE-TIME:${s.programDateTime}`);
    out.push(`#EXTINF:${s.durationRaw},${s.title}`);
    if (s.byterange) out.push(`#EXT-X-BYTERANGE:${s.byterange}`);
    if (s.gap) out.push("#EXT-X-GAP");
    out.push(s.uri);
  }
  if (pl.endList) out.push("#EXT-X-ENDLIST");
  return out.join("\n") + "\n";
}
