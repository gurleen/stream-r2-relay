/**
 * POST /webhooks/stream: authenticates Stream's webhook, then starts or stops
 * the relay Durable Object for the live input.
 */
import { parseLiveInputEvent, verifyStreamWebhook } from "./cloudflare/stream";
import type { Env } from "./env";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export async function handleStreamWebhook(request: Request, env: Env, nowSeconds = Math.floor(Date.now() / 1000)): Promise<Response> {
  const rawBody = await request.text();
  const auth = await verifyStreamWebhook({
    headers: request.headers,
    rawBody,
    secret: env.STREAM_WEBHOOK_SECRET,
    nowSeconds,
  });
  if (!auth.ok) return json(401, { ok: false, error: auth.reason });

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return json(400, { ok: false, error: "invalid JSON" });
  }
  const event = parseLiveInputEvent(body);
  if (!event) return json(200, { ok: true, action: "ignored", reason: "not a live input event" });
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(event.inputId)) return json(400, { ok: false, error: "bad input id" });

  const relay = env.RELAY.get(env.RELAY.idFromName(event.inputId));
  switch (event.type) {
    case "connected":
      await relay.start(event.inputId);
      return json(200, { ok: true, action: "started", inputId: event.inputId });
    case "disconnected":
      await relay.stop();
      return json(200, { ok: true, action: "stopping", inputId: event.inputId });
    default:
      // live_input.errored and unknown events: log only. Stream keeps the
      // input; a later disconnected/connected drives the relay.
      console.log(`stream webhook: ${event.rawType} for ${event.inputId}`);
      return json(200, { ok: true, action: "ignored", event: event.rawType });
  }
}
