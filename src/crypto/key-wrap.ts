/**
 * Wraps per-stream AES-128 content keys for storage in Durable Object storage.
 *
 * KEK = HKDF-SHA256(KEY_ENCRYPTION_SECRET, info="stream-r2-relay/kek/v1") as
 * an AES-256-GCM key. The stream ID is bound in as additional authenticated
 * data so a wrapped key cannot be moved to another stream.
 * Format: "v1.<base64url iv>.<base64url ciphertext+tag>".
 */
import { base64UrlDecode, base64UrlEncode, utf8 } from "./encoding";

async function kek(secret: string): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey("raw", utf8(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8("stream-r2-relay/kek/v1") },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function wrapKey(secret: string, streamId: string, raw: Uint8Array<ArrayBuffer>): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8(streamId) },
    await kek(secret),
    raw,
  );
  return `v1.${base64UrlEncode(iv)}.${base64UrlEncode(new Uint8Array(ct))}`;
}

export async function unwrapKey(secret: string, streamId: string, wrapped: string): Promise<Uint8Array<ArrayBuffer>> {
  const [v, ivB64, ctB64] = wrapped.split(".");
  if (v !== "v1" || !ivB64 || !ctB64) throw new Error("unsupported wrapped key format");
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64UrlDecode(ivB64), additionalData: utf8(streamId) },
    await kek(secret),
    base64UrlDecode(ctB64),
  );
  return new Uint8Array(pt);
}
