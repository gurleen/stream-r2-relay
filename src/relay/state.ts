import type { AttrList } from "../hls/attrs";

export interface WindowEntry {
  /** Media sequence number in OUR playlist (also the AES IV). */
  seq: number;
  /** Relative URI in our playlist, e.g. "1520.m4s". */
  uri: string;
  duration: number;
  /** EXTINF duration exactly as Stream wrote it. */
  durationRaw: string;
  title: string;
  discontinuity: boolean;
  programDateTime?: string;
  /** Relative URI of our copy of the init section, e.g. "init-0.mp4". */
  map?: string;
  /** Source media sequence number this entry was copied from. */
  sourceSeq: number;
}

export interface RenditionState {
  name: string;
  kind: "video" | "audio";
  /** Stable identity derived from master attributes (not URIs, which may carry tokens). */
  identity: string;
  /** Position in Stream's master playlist, used to keep variant order. */
  order: number;
  sourceUrl: string;
  /** EXT-X-STREAM-INF (video) or EXT-X-MEDIA (audio) attributes, minus URI. */
  attrs: AttrList;
  /** Present in the latest master playlist. */
  active: boolean;
  lastSourceSeq: number | null;
  nextSeq: number | null;
  pendingDiscontinuity: boolean;
  discontinuitySequence: number;
  targetDuration: number;
  version?: number;
  independentSegments: boolean;
  window: WindowEntry[];
  /** Source init identity ("uri|byterange") -> our init file name. */
  maps: Record<string, string>;
  mapCounter: number;
  sourceEnded: boolean;
  /** We wrote EXT-X-ENDLIST. */
  ended: boolean;
  lastPlaylistWriteAt: number | null;
  lastSegmentAt: number | null;
  errors: number;
  lastError?: string;
}

export type RelayStatus = "idle" | "running" | "stopping" | "ended";

export interface RelayState {
  streamId: string;
  status: RelayStatus;
  startedAt: number | null;
  stopRequestedAt: number | null;
  masterFetchedAt: number | null;
  /** Force a master re-read on the next opportunity (404 seen, start). */
  masterStale: boolean;
  masterVersion?: number;
  masterIndependentSegments: boolean;
  /** Pass-through EXT-X-MEDIA tags without URI (e.g. CLOSED-CAPTIONS). */
  masterExtraMedia: AttrList[];
  masterWritten: string | null;
  renditions: Record<string, RenditionState>;
  /** identity -> rendition name, so names stay stable across master re-reads. */
  names: Record<string, string>;
  ticks: number;
  lastError?: string;
}

export function initialRelayState(streamId: string): RelayState {
  return {
    streamId,
    status: "idle",
    startedAt: null,
    stopRequestedAt: null,
    masterFetchedAt: null,
    masterStale: true,
    masterIndependentSegments: false,
    masterExtraMedia: [],
    masterWritten: null,
    renditions: {},
    names: {},
    ticks: 0,
  };
}
