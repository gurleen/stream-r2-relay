/**
 * Single Worker: Stream webhook, viewer edge (playlists, segments, keys),
 * relay status, and DEV_MODE helpers. Relay and session state live in the
 * RelayDO and SessionsDO Durable Objects exported below.
 */
import { PLAYER_HTML } from "./dev/player";
import { corsPreflight, handleKey, handleLive, isValidStreamId, mintViewerSession, TOKEN_COOKIE, withCors } from "./edge/edge";
import { type Env, intVar, isDevMode } from "./env";
import { timingSafeEqualString } from "./crypto/encoding";
import { handleStreamWebhook } from "./webhook";

export { RelayDO } from "./relay/relay-do";
export { SessionsDO } from "./sessions/sessions-do";
export { signViewerToken, verifyViewerToken } from "./crypto/viewer-token";
export { mintViewerSession } from "./edge/edge";

function json(status: number, body: unknown, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

const notFound = () => json(404, { error: "not found" });

function statusAllowed(request: Request, env: Env): boolean {
  if (env.ADMIN_TOKEN) {
    const auth = request.headers.get("authorization") ?? "";
    return timingSafeEqualString(auth, `Bearer ${env.ADMIN_TOKEN}`);
  }
  return isDevMode(env);
}

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (method === "OPTIONS") return corsPreflight(request, env);

  if (path === "/webhooks/stream") {
    return method === "POST" ? handleStreamWebhook(request, env) : json(405, { error: "method not allowed" });
  }

  let m = /^\/live\/([^/]+)\/(.+)$/.exec(path);
  if (m) {
    if (method !== "GET" && method !== "HEAD") return json(405, { error: "method not allowed" });
    return withCors(request, env, await handleLive(request, env, ctx, m[1]!, m[2]!));
  }

  m = /^\/keys\/([^/]+)$/.exec(path);
  if (m) {
    if (method !== "GET") return json(405, { error: "method not allowed" });
    return withCors(request, env, await handleKey(request, env, m[1]!));
  }

  m = /^\/status\/([^/]+)$/.exec(path);
  if (m && method === "GET") {
    if (!statusAllowed(request, env)) return notFound();
    if (!isValidStreamId(m[1]!)) return notFound();
    const status = await env.RELAY.get(env.RELAY.idFromName(m[1]!)).status();
    return status ? json(200, status) : notFound();
  }

  if (!isDevMode(env)) return notFound();

  // ----- DEV_MODE only below -----
  if (path === "/auth/token" && method === "POST") {
    let body: { viewerId?: unknown; streamId?: unknown; ttlSeconds?: unknown };
    try {
      body = await request.json();
    } catch {
      return json(400, { error: "invalid JSON" });
    }
    if (typeof body.viewerId !== "string" || typeof body.streamId !== "string" || !isValidStreamId(body.streamId)) {
      return json(400, { error: "viewerId and streamId required" });
    }
    const ttl = typeof body.ttlSeconds === "number" ? body.ttlSeconds : intVar(env.VIEWER_TOKEN_TTL_S, 300);
    const { token, payload, evicted } = await mintViewerSession(env, body.viewerId, body.streamId, { ttlSeconds: ttl });
    return json(
      200,
      { token, sid: payload.sid, exp: payload.exp, evicted, playbackUrl: `/live/${body.streamId}/master.m3u8?t=${encodeURIComponent(token)}` },
      { "set-cookie": `${TOKEN_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttl}` },
    );
  }

  m = /^\/dev\/relay\/([^/]+)\/(start|stop)$/.exec(path);
  if (m && method === "POST") {
    if (!isValidStreamId(m[1]!)) return notFound();
    const stub = env.RELAY.get(env.RELAY.idFromName(m[1]!));
    return json(200, m[2] === "start" ? await stub.start(m[1]!) : await stub.stop());
  }

  if ((path === "/dev/player" || path === "/") && method === "GET") {
    return new Response(PLAYER_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
  }

  return notFound();
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (e) {
      console.error(e);
      return json(500, { error: "internal error" });
    }
  },
} satisfies ExportedHandler<Env>;
