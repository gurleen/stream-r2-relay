/**
 * Appends `name=value` to every URI in a playlist: URI lines and URI="..."
 * attributes (EXT-X-KEY, EXT-X-MAP, EXT-X-MEDIA, EXT-X-I-FRAME-STREAM-INF).
 * Used by the edge Worker when the viewer token arrived as a query parameter,
 * so players without cookie support (native Safari/AVPlayer) carry it along.
 */
export function addQueryToPlaylistUris(text: string, name: string, value: string): string {
  const param = `${encodeURIComponent(name)}=${encodeURIComponent(value)}`;
  const add = (uri: string): string => {
    if (uri.startsWith("data:")) return uri;
    const hash = uri.indexOf("#");
    const base = hash === -1 ? uri : uri.slice(0, hash);
    const frag = hash === -1 ? "" : uri.slice(hash);
    return `${base}${base.includes("?") ? "&" : "?"}${param}${frag}`;
  };
  return text
    .split("\n")
    .map((raw) => {
      const line = raw.replace(/\r$/, "");
      if (line.trim() === "") return raw;
      if (!line.startsWith("#")) return add(line.trim());
      return line.replace(/URI="([^"]*)"/g, (_m, uri: string) => `URI="${add(uri)}"`);
    })
    .join("\n");
}
