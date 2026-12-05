/**
 * Whole-segment AES-128 encryption for HLS (RFC 8216 §5.2, METHOD=AES-128).
 *
 * - AES-128-CBC with PKCS#7 padding over the entire segment (WebCrypto's
 *   AES-CBC pads with PKCS#7).
 * - When EXT-X-KEY has no IV attribute, the IV is the segment's Media
 *   Sequence Number as a 128-bit big-endian integer (RFC 8216 §5.2). Our
 *   playlists omit IV, so the relay encrypts each segment with the IV derived
 *   from the media sequence number it gets in OUR playlist.
 */
export const AES_KEY_BYTES = 16;

export function ivForSequence(seq: number): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new RangeError(`bad media sequence ${seq}`);
  const iv = new Uint8Array(16);
  let v = BigInt(seq);
  for (let i = 15; i >= 0 && v > 0n; i--) {
    iv[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return iv;
}

export function generateSegmentKey(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(AES_KEY_BYTES));
}

export async function importSegmentKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  if (raw.length !== AES_KEY_BYTES) throw new RangeError("AES-128 key must be 16 bytes");
  return crypto.subtle.importKey("raw", raw, { name: "AES-CBC" }, false, ["encrypt", "decrypt"]);
}

export async function encryptSegment(
  key: CryptoKey,
  iv: Uint8Array<ArrayBuffer>,
  data: ArrayBuffer | Uint8Array<ArrayBuffer>,
): Promise<ArrayBuffer> {
  return crypto.subtle.encrypt({ name: "AES-CBC", iv }, key, data);
}

export async function decryptSegment(
  key: CryptoKey,
  iv: Uint8Array<ArrayBuffer>,
  data: ArrayBuffer | Uint8Array<ArrayBuffer>,
): Promise<ArrayBuffer> {
  return crypto.subtle.decrypt({ name: "AES-CBC", iv }, key, data);
}
