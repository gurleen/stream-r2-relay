/**
 * Viewer path: /live/<streamId>/... (playlists, segments, init sections) and
 * /keys/<streamId> (AES-128 key).
 *
 * Every request carries a viewer token (cookie `vt` or `?t=`). Validation:
 *  - all requests: HMAC signature, expiry, token.streamId === path streamId;
 *  - playlist and key requests also: the session (sid) is still active in the
 *    viewer's SessionsDO. Segment requests skip this check so a busy stream
 *    does not cost a Durable Object call per segment. The result is cached
 *    in-isolate for SESSION_CHECK_TTL_MS. Trade-off: an evicted session can
 *    keep fetching segments it already knows about until its token expires
 *    (default 5 min) but stalls at its next playlist reload once the cached
 *    check lapses, and cannot fetch the key again.
 *
 * Segments are served from caches.default (falling back to storage) with the
 * token and every other query parameter stripped from the cache key, so
 * per-viewer tokens do not fragment the cache. Playlists are never cached.
 */
import { unwrapKey } from "../crypto/key-wrap";
import { signViewerToken, type ViewerTokenPayload, verifyViewerToken } from "../crypto/viewer-token";
import { type Env, intVar } from "../env";
import { PLAYLIST_CONTENT_TYPE, contentTypeForKey } from "../hls/media-types";
import { addQueryToPlaylistUris } from "../hls/rewrite";
import { SEGMENT_CACHE_CONTROL } from "../relay/engine";
import { storeFromEnv } from "../storage";

export const TOKEN_QUERY_PARAM = "t";
export const TOKEN_COOKIE = "vt";
const STREAM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PATH_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)?$/;
const KEY_CACHE_TTL_MS = 60_000;

// In-isolate caches. Best effort: each isolate keeps its own copy.
const sessionCache = new Map<string, { ok: boolean; until: number }>();
const keyCache = new Map<string, { key: Uint8Array<ArrayBuffer>; until: number }>();

/** For tests. */
export function clearEdgeCaches(): void {
  sessionCache.clear();
  keyCache.clear();
}

export function isValidStreamId(id: string): boolean {
  return STREAM_ID_RE.test(id);
}

function text(status: number, body: string, extra: HeadersInit = {}): Response {
  return new Response(body + "\n", {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...extra },
  });
}

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}

interface Authed {
  payload: ViewerTokenPayload;
  token: string;
  via: "query" | "cookie";
}

async function checkSession(env: Env, payload: ViewerTokenPayload): Promise<boolean> {
  const ttl = intVar(env.SESSION_CHECK_TTL_MS, 5000);
  const cacheKey = `${payload.viewerId}\n${payload.sid}`;
  const now = Date.now();
  const hit = sessionCache.get(cacheKey);
  if (ttl > 0 && hit && hit.until > now) return hit.ok;
  const stub = env.SESSIONS.get(env.SESSIONS.idFromName(payload.viewerId));
  const res = await stub.check(payload.sid, intVar(env.MAX_SESSIONS, 1), true);
  if (ttl > 0) sessionCache.set(cacheKey, { ok: res.ok, until: now + ttl });
  return res.ok;
}

/** Validates the viewer token; returns an error Response on failure. */
export async function authenticate(
  request: Request,
  env: Env,
  streamId: string,
  opts: { session: boolean },
): Promise<Authed | Response> {
  const url = new URL(request.url);
  const q = url.searchParams.get(TOKEN_QUERY_PARAM);
  const c = readCookie(request.headers.get("cookie"), TOKEN_COOKIE);
  const token = q ?? c;
  if (!token) return text(401, "missing viewer token");
  const res = await verifyViewerToken(env.VIEWER_TOKEN_SECRET, token);
  if (!res.ok) return text(401, `invalid viewer token: ${res.reason}`);
  if (res.payload.streamId !== streamId) return text(403, "token not valid for this stream");
  if (opts.session && !(await checkSession(env, res.payload))) return text(403, "session revoked");
  return { payload: res.payload, token, via: q ? "query" : "cookie" };
}

export async function handleLive(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  streamId: string,
  path: string,
): Promise<Response> {
  if (!isValidStreamId(streamId) || !PATH_RE.test(path) || path.includes("..")) {
    return text(404, "not found");
  }
  const isPlaylist = path.endsWith(".m3u8");
  const auth = await authenticate(request, env, streamId, { session: isPlaylist });
  if (auth instanceof Response) return auth;

  const objectKey = `live/${streamId}/${path}`;
  const store = storeFromEnv(env);

  if (isPlaylist) {
    const obj = await store.get(objectKey);
    if (!obj) return text(404, "not found");
    let body = await new Response(obj.body).arrayBuffer().then((b) => new TextDecoder().decode(b));
    if (auth.via === "query") body = addQueryToPlaylistUris(body, TOKEN_QUERY_PARAM, auth.token);
    return new Response(request.method === "HEAD" ? null : body, {
      headers: {
        "content-type": PLAYLIST_CONTENT_TYPE,
        "cache-control": "no-cache, no-store",
      },
    });
  }

  // Segments and init sections: shared cache, token-free key.
  const cacheUrl = new URL(request.url);
  cacheUrl.search = "";
  cacheUrl.hash = "";
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });
  const cache = caches.default;
  const cached = await cache.match(cacheKey);
  if (cached) {
    const r = new Response(request.method === "HEAD" ? null : cached.body, cached);
    r.headers.set("x-relay-cache", "HIT");
    return r;
  }
  const obj = await store.get(objectKey);
  if (!obj) return text(404, "not found");
  const headers = new Headers({
    "content-type": obj.contentType ?? contentTypeForKey(objectKey),
    "cache-control": obj.cacheControl ?? SEGMENT_CACHE_CONTROL,
  });
  if (obj.etag) headers.set("etag", obj.etag);
  if (obj.size !== undefined) headers.set("content-length", String(obj.size));
  const response = new Response(obj.body, { headers });
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  const out = new Response(request.method === "HEAD" ? null : response.body, response);
  out.headers.set("x-relay-cache", "MISS");
  return out;
}

export async function handleKey(request: Request, env: Env, streamId: string): Promise<Response> {
  if (!isValidStreamId(streamId)) return text(404, "not found");
  const auth = await authenticate(request, env, streamId, { session: true });
  if (auth instanceof Response) return auth;

  const now = Date.now();
  let key = keyCache.get(streamId);
  if (!key || key.until <= now) {
    const wrapped = await env.RELAY.get(env.RELAY.idFromName(streamId)).getWrappedKey();
    if (!wrapped) return text(404, "unknown stream");
    key = { key: await unwrapKey(env.KEY_ENCRYPTION_SECRET, streamId, wrapped), until: now + KEY_CACHE_TTL_MS };
    keyCache.set(streamId, key);
  }
  return new Response(key.key, {
    headers: {
      "content-type": "application/octet-stream",
      "cache-control": "private, no-store",
    },
  });
}

/**
 * Library function for the real app: registers a new session (evicting the
 * oldest beyond MAX_SESSIONS) and signs a viewer token for it.
 */
export async function mintViewerSession(
  env: Env,
  viewerId: string,
  streamId: string,
  opts: { ttlSeconds?: number; sid?: string } = {},
): Promise<{ token: string; payload: ViewerTokenPayload; evicted: string[] }> {
  const ttl = opts.ttlSeconds ?? intVar(env.VIEWER_TOKEN_TTL_S, 300);
  const sid = opts.sid ?? crypto.randomUUID();
  const stub = env.SESSIONS.get(env.SESSIONS.idFromName(viewerId));
  const reg = await stub.register(sid, intVar(env.MAX_SESSIONS, 1));
  if (!reg.ok) throw new Error("session was revoked");
  const payload: ViewerTokenPayload = { viewerId, streamId, sid, exp: Math.floor(Date.now() / 1000) + ttl };
  return { token: await signViewerToken(env.VIEWER_TOKEN_SECRET, payload), payload, evicted: reg.evicted };
}

/** CORS for player origins listed in ALLOWED_ORIGINS ("*" allows any, without credentials). */
export function withCors(request: Request, env: Env, response: Response): Response {
  const origin = request.headers.get("origin");
  const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!origin || allowed.length === 0) return response;
  const r = new Response(response.body, response);
  if (allowed.includes(origin)) {
    r.headers.set("access-control-allow-origin", origin);
    r.headers.set("access-control-allow-credentials", "true");
  } else if (allowed.includes("*")) {
    r.headers.set("access-control-allow-origin", "*");
  } else {
    return response;
  }
  r.headers.append("vary", "Origin");
  return r;
}

export function corsPreflight(request: Request, env: Env): Response {
  const r = withCors(request, env, new Response(null, { status: 204 }));
  r.headers.set("access-control-allow-methods", "GET, HEAD, OPTIONS");
  r.headers.set("access-control-allow-headers", request.headers.get("access-control-request-headers") ?? "");
  r.headers.set("access-control-max-age", "86400");
  return r;
}
