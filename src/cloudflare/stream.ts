/**
 * Everything specific to Cloudflare Stream lives in this module, because these
 * formats come from Stream's documentation and could not be checked against
 * the real service during the build. See README "Verify before deploy".
 *
 *  1. Manifest URL layout for a live input.
 *  2. Signed URL tokens (self-signed RS256 JWT using a Stream signing key).
 *  3. Webhook authentication (`Webhook-Signature` HMAC, plus the
 *     `cf-webhook-auth` shared secret used by Cloudflare Notifications, which
 *     is how live_input.* events are delivered).
 *  4. Webhook payload shape (live input ID and event type).
 */
import {
  base64ToBytes,
  base64UrlEncode,
  hexToBytes,
  hmacSha256Verify,
  timingSafeEqualString,
  utf8,
} from "../crypto/encoding";

// ---------------------------------------------------------------------------
// 1. Manifest URLs
// ---------------------------------------------------------------------------

export function streamOrigin(customerCode: string, override?: string): string {
  if (override) return override.replace(/\/+$/, "");
  return `https://customer-${customerCode}.cloudflarestream.com`;
}

/**
 * HLS master playlist for a live input. `idOrToken` is the live input ID, or
 * a signed token when the input requires signed URLs (the token replaces the
 * ID in the path).
 */
export function liveManifestUrl(origin: string, idOrToken: string): string {
  return `${origin}/${encodeURIComponent(idOrToken)}/manifest/video.m3u8`;
}

// ---------------------------------------------------------------------------
// 2. Signed URL tokens
// ---------------------------------------------------------------------------

export interface StreamSigningKey {
  id: string;
  jwk: JsonWebKey;
}

/**
 * Accepts the JSON returned by `POST /accounts/{id}/stream/keys`:
 * `{"id": "...", "jwk": "<base64 of JWK JSON>", "pem": "..."}`. `jwk` may also
 * be given as a JSON object. Only the JWK is used: the PEM is PKCS#1, which
 * WebCrypto cannot import directly.
 */
export function parseSigningKey(raw: string): StreamSigningKey {
  let obj: { id?: unknown; jwk?: unknown };
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new Error("STREAM_SIGNING_KEY must be JSON: {\"id\": ..., \"jwk\": ...}");
  }
  if (typeof obj.id !== "string" || !obj.jwk) throw new Error("STREAM_SIGNING_KEY needs id and jwk");
  const jwk =
    typeof obj.jwk === "string"
      ? (JSON.parse(new TextDecoder().decode(base64ToBytes(obj.jwk))) as JsonWebKey)
      : (obj.jwk as JsonWebKey);
  return { id: obj.id, jwk };
}

/**
 * Mints a Stream signed-URL token: an RS256 JWT with header {alg, kid} and
 * claims {sub: <video or live input ID>, kid, exp, nbf}.
 */
export async function mintStreamToken(
  key: StreamSigningKey,
  subject: string,
  opts: { nowSeconds: number; ttlSeconds: number },
): Promise<string> {
  const header = { alg: "RS256", kid: key.id };
  const claims = {
    sub: subject,
    kid: key.id,
    exp: opts.nowSeconds + opts.ttlSeconds,
    nbf: opts.nowSeconds - 60,
  };
  const signingInput = `${base64UrlEncode(utf8(JSON.stringify(header)))}.${base64UrlEncode(
    utf8(JSON.stringify(claims)),
  )}`;
  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    { ...key.jwk, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", cryptoKey, utf8(signingInput));
  return `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`;
}

/** Builds the live manifest URL, minting (and caching) a signed token when configured. */
export class StreamManifestUrlProvider {
  private cached: { url: string; exp: number } | null = null;
  private readonly key: StreamSigningKey | null;

  constructor(
    private readonly origin: string,
    private readonly inputId: string,
    signingKeyJson: string | undefined,
    private readonly ttlSeconds = 3600,
  ) {
    this.key = signingKeyJson ? parseSigningKey(signingKeyJson) : null;
  }

  get signed(): boolean {
    return this.key !== null;
  }

  async url(nowMs: number): Promise<string> {
    if (!this.key) return liveManifestUrl(this.origin, this.inputId);
    const now = Math.floor(nowMs / 1000);
    if (this.cached && this.cached.exp - now > 300) return this.cached.url;
    const token = await mintStreamToken(this.key, this.inputId, { nowSeconds: now, ttlSeconds: this.ttlSeconds });
    this.cached = { url: liveManifestUrl(this.origin, token), exp: now + this.ttlSeconds };
    return this.cached.url;
  }
}

// ---------------------------------------------------------------------------
// 3. Webhook authentication
// ---------------------------------------------------------------------------

export type WebhookAuthResult =
  | { ok: true; scheme: "webhook-signature" | "notification-secret" }
  | { ok: false; reason: string };

export const WEBHOOK_TOLERANCE_SECONDS = 300;

/**
 * Stream webhooks: `Webhook-Signature: time=<unix>,sig1=<hex>` where
 * sig1 = hex(HMAC-SHA256(secret, `${time}.${rawBody}`)). Requests whose time
 * is more than `toleranceSeconds` away from now are rejected as replays.
 *
 * Cloudflare Notifications webhooks (used for live_input.connected /
 * disconnected): header `cf-webhook-auth: <secret>`. There is no signature,
 * so replay protection relies on the payload's `ts` field.
 */
export async function verifyStreamWebhook(args: {
  headers: Headers;
  rawBody: string;
  secret: string;
  nowSeconds: number;
  toleranceSeconds?: number;
}): Promise<WebhookAuthResult> {
  const tolerance = args.toleranceSeconds ?? WEBHOOK_TOLERANCE_SECONDS;
  if (!args.secret) return { ok: false, reason: "webhook secret not configured" };

  const sigHeader = args.headers.get("Webhook-Signature");
  if (sigHeader) {
    const parts = new Map<string, string>();
    for (const p of sigHeader.split(",")) {
      const eq = p.indexOf("=");
      if (eq > 0) parts.set(p.slice(0, eq).trim(), p.slice(eq + 1).trim());
    }
    const time = parts.get("time");
    const sig = parts.get("sig1");
    if (!time || !sig || !/^\d+$/.test(time)) return { ok: false, reason: "malformed Webhook-Signature" };
    if (Math.abs(args.nowSeconds - Number(time)) > tolerance) {
      return { ok: false, reason: "timestamp outside tolerance (possible replay)" };
    }
    let mac: Uint8Array<ArrayBuffer>;
    try {
      mac = hexToBytes(sig);
    } catch {
      return { ok: false, reason: "malformed Webhook-Signature" };
    }
    const valid = await hmacSha256Verify(args.secret, `${time}.${args.rawBody}`, mac);
    return valid ? { ok: true, scheme: "webhook-signature" } : { ok: false, reason: "bad signature" };
  }

  const shared = args.headers.get("cf-webhook-auth");
  if (shared) {
    if (!timingSafeEqualString(shared, args.secret)) return { ok: false, reason: "bad cf-webhook-auth secret" };
    let ts: unknown;
    try {
      ts = (JSON.parse(args.rawBody) as { ts?: unknown }).ts;
    } catch {
      return { ok: false, reason: "invalid JSON body" };
    }
    if (typeof ts !== "number" || Math.abs(args.nowSeconds - ts) > tolerance) {
      return { ok: false, reason: "timestamp outside tolerance (possible replay)" };
    }
    return { ok: true, scheme: "notification-secret" };
  }

  return { ok: false, reason: "missing Webhook-Signature" };
}

/** Test/dev helper: produces a valid `Webhook-Signature` header value. */
export async function signStreamWebhook(secret: string, rawBody: string, timeSeconds: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(`${timeSeconds}.${rawBody}`)));
  const hex = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  return `time=${timeSeconds},sig1=${hex}`;
}

// ---------------------------------------------------------------------------
// 4. Webhook payloads
// ---------------------------------------------------------------------------

export type LiveInputEventType = "connected" | "disconnected" | "errored" | "other";

export interface LiveInputEvent {
  inputId: string;
  type: LiveInputEventType;
  rawType: string;
}

/**
 * Notifications payload (documented shape):
 * {"name": "...", "text": "...", "data": {"notification_name": "Stream Live Input",
 *  "input_id": "<id>", "event_type": "live_input.connected", "updated_at": "..."}, "ts": 1700000000}
 * Flat variants ({input_id, event_type}) are accepted too.
 */
export function parseLiveInputEvent(body: unknown): LiveInputEvent | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  const data = (typeof b.data === "object" && b.data !== null ? b.data : b) as Record<string, unknown>;
  const inputId = data.input_id ?? data.inputId ?? data.live_input_id;
  const rawType = data.event_type ?? data.eventType ?? data.event;
  if (typeof inputId !== "string" || typeof rawType !== "string") return null;
  const type: LiveInputEventType =
    rawType === "live_input.connected"
      ? "connected"
      : rawType === "live_input.disconnected"
        ? "disconnected"
        : rawType === "live_input.errored"
          ? "errored"
          : "other";
  return { inputId, type, rawType };
}
