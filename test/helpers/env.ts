import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../../src/index";
import { signViewerToken, type ViewerTokenPayload } from "../../src/crypto/viewer-token";

export const BASE = "https://relay.example.com";

/** Calls the Worker's fetch handler and waits for waitUntil() work (cache puts). */
export async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${BASE}${path}`, init) as Request<unknown, IncomingRequestCfProperties>, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export async function token(p: Partial<ViewerTokenPayload> & { streamId: string }): Promise<string> {
  return signViewerToken(env.VIEWER_TOKEN_SECRET, {
    viewerId: "viewer-1",
    sid: crypto.randomUUID(),
    exp: Math.floor(Date.now() / 1000) + 300,
    ...p,
  });
}

export async function mint(viewerId: string, streamId: string): Promise<{ token: string; sid: string }> {
  const res = await call("/auth/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ viewerId, streamId }),
  });
  if (!res.ok) throw new Error(`mint failed ${res.status}`);
  return res.json();
}
