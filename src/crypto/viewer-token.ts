/**
 * Short-lived viewer tokens: base64url(JSON payload) "." base64url(HMAC-SHA256).
 * Payload: { viewerId, streamId, exp (unix seconds), sid }.
 */
import { base64UrlDecode, base64UrlEncode, hmacSha256, hmacSha256Verify, utf8 } from "./encoding";

export interface ViewerTokenPayload {
  viewerId: string;
  streamId: string;
  /** Expiry, unix seconds. */
  exp: number;
  /** Session ID, checked against the sessions Durable Object. */
  sid: string;
}

export type VerifyResult =
  | { ok: true; payload: ViewerTokenPayload }
  | { ok: false; reason: "malformed" | "bad_signature" | "expired" };

export async function signViewerToken(secret: string, payload: ViewerTokenPayload): Promise<string> {
  const body = base64UrlEncode(utf8(JSON.stringify(payload)));
  const sig = base64UrlEncode(await hmacSha256(secret, body));
  return `${body}.${sig}`;
}

export async function verifyViewerToken(
  secret: string,
  token: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<VerifyResult> {
  const parts = token.split(".");
  if (parts.length !== 2) return { ok: false, reason: "malformed" };
  const [body, sig] = parts as [string, string];
  let mac: Uint8Array<ArrayBuffer>;
  try {
    mac = base64UrlDecode(sig);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!(await hmacSha256Verify(secret, body, mac))) return { ok: false, reason: "bad_signature" };
  let payload: ViewerTokenPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(body)));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (
    typeof payload !== "object" ||
    payload === null ||
    typeof payload.viewerId !== "string" ||
    typeof payload.streamId !== "string" ||
    typeof payload.sid !== "string" ||
    typeof payload.exp !== "number"
  ) {
    return { ok: false, reason: "malformed" };
  }
  if (payload.exp <= nowSeconds) return { ok: false, reason: "expired" };
  return { ok: true, payload };
}
