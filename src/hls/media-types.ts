export const PLAYLIST_CONTENT_TYPE = "application/vnd.apple.mpegurl";

const BY_EXT: Record<string, string> = {
  m3u8: PLAYLIST_CONTENT_TYPE,
  ts: "video/mp2t",
  m4s: "video/iso.segment",
  mp4: "video/mp4",
  cmfv: "video/mp4",
  cmfa: "audio/mp4",
  m4a: "audio/mp4",
  aac: "audio/aac",
  mp3: "audio/mpeg",
  vtt: "text/vtt",
};

export function contentTypeForKey(key: string): string {
  const ext = key.slice(key.lastIndexOf(".") + 1).toLowerCase();
  return BY_EXT[ext] ?? "application/octet-stream";
}

/**
 * Picks the file extension for a relayed segment: the source URI's extension
 * if it is a known media type, otherwise sniffed from the bytes.
 */
export function segmentExtension(sourceUri: string, bytes: Uint8Array, hasInitSection: boolean): string {
  let path = sourceUri;
  try {
    path = new URL(sourceUri, "http://x/").pathname;
  } catch {
    /* keep raw */
  }
  const dot = path.lastIndexOf(".");
  const ext = dot === -1 ? "" : path.slice(dot + 1).toLowerCase();
  if (ext && ext !== "m3u8" && ext in BY_EXT) return ext;
  if (bytes[0] === 0x47) return "ts"; // MPEG-TS sync byte
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return "aac"; // ID3-prefixed packed audio
  return hasInitSection ? "m4s" : "ts";
}
