/**
 * HLS attribute lists (RFC 8216 §4.2).
 *
 * Values are kept raw (quoted strings keep their quotes) so that a parsed tag
 * can be written back byte-for-byte. Use `getAttr` for the unquoted value.
 */
export type AttrList = Array<[name: string, rawValue: string]>;

export function parseAttrs(input: string): AttrList {
  const out: AttrList = [];
  let i = 0;
  const n = input.length;
  while (i < n) {
    while (i < n && (input[i] === "," || input[i] === " ")) i++;
    if (i >= n) break;
    const eq = input.indexOf("=", i);
    if (eq === -1) break;
    const name = input.slice(i, eq).trim();
    i = eq + 1;
    let value: string;
    if (input[i] === '"') {
      const close = input.indexOf('"', i + 1);
      const end = close === -1 ? n : close + 1;
      value = input.slice(i, end);
      i = end;
    } else {
      const comma = input.indexOf(",", i);
      const end = comma === -1 ? n : comma;
      value = input.slice(i, end).trim();
      i = end;
    }
    out.push([name, value]);
  }
  return out;
}

export function formatAttrs(attrs: AttrList): string {
  return attrs.map(([k, v]) => `${k}=${v}`).join(",");
}

export function unquote(raw: string): string {
  return raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
}

export function getAttr(attrs: AttrList, name: string): string | undefined {
  const hit = attrs.find(([k]) => k === name);
  return hit ? unquote(hit[1]) : undefined;
}

/** Returns a copy with `name` set. `quoted` wraps the value in double quotes. */
export function setAttr(attrs: AttrList, name: string, value: string, quoted: boolean): AttrList {
  const raw = quoted ? `"${value}"` : value;
  const copy: AttrList = attrs.map(([k, v]) => [k, v]);
  const idx = copy.findIndex(([k]) => k === name);
  if (idx === -1) copy.push([name, raw]);
  else copy[idx] = [name, raw];
  return copy;
}

export function removeAttr(attrs: AttrList, name: string): AttrList {
  return attrs.filter(([k]) => k !== name);
}
