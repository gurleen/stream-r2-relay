import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  liveManifestUrl,
  mintStreamToken,
  parseLiveInputEvent,
  parseSigningKey,
  signStreamWebhook,
  StreamManifestUrlProvider,
  verifyStreamWebhook,
} from "../src/cloudflare/stream";
import { base64UrlDecode, bytesToBase64, utf8 } from "../src/crypto/encoding";
import { handleStreamWebhook } from "../src/webhook";

const SECRET = "whsec-test";
const NOW = 1_765_000_000;

function event(inputId: string, type: string) {
  return JSON.stringify({
    name: "Live Webhook",
    text: `Notification type: Stream Live Input\nInput ID: ${inputId}\nEvent type: ${type}`,
    data: {
      notification_name: "Stream Live Input",
      input_id: inputId,
      event_type: type,
      updated_at: "2026-12-05T18:00:00Z",
    },
    ts: NOW,
  });
}

async function signedRequest(body: string, time = NOW, secret = SECRET): Promise<Request> {
  return new Request("https://relay.example.com/webhooks/stream", {
    method: "POST",
    headers: { "content-type": "application/json", "Webhook-Signature": await signStreamWebhook(secret, body, time) },
    body,
  });
}

afterEach(() => vi.restoreAllMocks());

describe("Stream webhook signature", () => {
  it("accepts a valid signature", async () => {
    const body = event("in1", "live_input.connected");
    const headers = new Headers({ "Webhook-Signature": await signStreamWebhook(SECRET, body, NOW) });
    expect(await verifyStreamWebhook({ headers, rawBody: body, secret: SECRET, nowSeconds: NOW + 10 })).toEqual({
      ok: true,
      scheme: "webhook-signature",
    });
  });

  it("rejects an invalid signature, a tampered body and a malformed header", async () => {
    const body = event("in1", "live_input.connected");
    const sig = await signStreamWebhook("other-secret", body, NOW);
    const bad = await verifyStreamWebhook({
      headers: new Headers({ "Webhook-Signature": sig }),
      rawBody: body,
      secret: SECRET,
      nowSeconds: NOW,
    });
    expect(bad).toEqual({ ok: false, reason: "bad signature" });

    const good = await signStreamWebhook(SECRET, body, NOW);
    const tampered = await verifyStreamWebhook({
      headers: new Headers({ "Webhook-Signature": good }),
      rawBody: body.replace("in1", "in2"),
      secret: SECRET,
      nowSeconds: NOW,
    });
    expect(tampered.ok).toBe(false);

    for (const h of ["time=abc,sig1=00", "sig1=00", `time=${NOW},sig1=zz`]) {
      const r = await verifyStreamWebhook({
        headers: new Headers({ "Webhook-Signature": h }),
        rawBody: body,
        secret: SECRET,
        nowSeconds: NOW,
      });
      expect(r).toMatchObject({ ok: false, reason: "malformed Webhook-Signature" });
    }
    const none = await verifyStreamWebhook({ headers: new Headers(), rawBody: body, secret: SECRET, nowSeconds: NOW });
    expect(none).toMatchObject({ ok: false });
  });

  it("rejects a replayed (stale) timestamp even with a valid signature", async () => {
    const body = event("in1", "live_input.connected");
    const old = NOW - 3600;
    const headers = new Headers({ "Webhook-Signature": await signStreamWebhook(SECRET, body, old) });
    const r = await verifyStreamWebhook({ headers, rawBody: body, secret: SECRET, nowSeconds: NOW });
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining("replay") });
    // Far-future timestamps are rejected too.
    const future = new Headers({ "Webhook-Signature": await signStreamWebhook(SECRET, body, NOW + 3600) });
    expect((await verifyStreamWebhook({ headers: future, rawBody: body, secret: SECRET, nowSeconds: NOW })).ok).toBe(false);
  });

  it("accepts Cloudflare Notifications' cf-webhook-auth secret with a fresh ts", async () => {
    const body = event("in1", "live_input.connected");
    const ok = await verifyStreamWebhook({
      headers: new Headers({ "cf-webhook-auth": SECRET }),
      rawBody: body,
      secret: SECRET,
      nowSeconds: NOW + 5,
    });
    expect(ok).toEqual({ ok: true, scheme: "notification-secret" });
    const wrong = await verifyStreamWebhook({
      headers: new Headers({ "cf-webhook-auth": "nope" }),
      rawBody: body,
      secret: SECRET,
      nowSeconds: NOW,
    });
    expect(wrong.ok).toBe(false);
    const replay = await verifyStreamWebhook({
      headers: new Headers({ "cf-webhook-auth": SECRET }),
      rawBody: body,
      secret: SECRET,
      nowSeconds: NOW + 3600,
    });
    expect(replay.ok).toBe(false);
  });
});

describe("Stream webhook payloads", () => {
  it("parses Notifications and flat payloads", () => {
    expect(parseLiveInputEvent(JSON.parse(event("abc", "live_input.connected")))).toEqual({
      inputId: "abc",
      type: "connected",
      rawType: "live_input.connected",
    });
    expect(parseLiveInputEvent({ input_id: "x", event_type: "live_input.disconnected" })?.type).toBe("disconnected");
    expect(parseLiveInputEvent({ input_id: "x", event_type: "live_input.errored" })?.type).toBe("errored");
    expect(parseLiveInputEvent({ uid: "video", readyToStream: true })).toBeNull();
    expect(parseLiveInputEvent("nope")).toBeNull();
  });
});

describe("POST /webhooks/stream", () => {
  it("starts and stops the relay Durable Object", async () => {
    // Keep the relay's alarm away from the network.
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("not found", { status: 404 }));
    const inputId = "wh-input-1";
    const start = await handleStreamWebhook(await signedRequest(event(inputId, "live_input.connected")), env, NOW);
    expect(start.status).toBe(200);
    expect(await start.json()).toMatchObject({ action: "started", inputId });

    const stub = env.RELAY.get(env.RELAY.idFromName(inputId));
    expect((await stub.status())?.status).toBe("running");

    const stop = await handleStreamWebhook(await signedRequest(event(inputId, "live_input.disconnected")), env, NOW);
    expect(await stop.json()).toMatchObject({ action: "stopping" });
    expect(["stopping", "ended"]).toContain((await stub.status())?.status);
    // With every origin request 404ing and no grace period, the next alarm ends the relay.
    await vi.waitFor(async () => expect((await stub.status())?.status).toBe("ended"), { timeout: 5000 });
  });

  it("rejects bad signatures and replays with 401 without touching the relay", async () => {
    const inputId = "wh-input-2";
    const bad = await handleStreamWebhook(
      await signedRequest(event(inputId, "live_input.connected"), NOW, "wrong"),
      env,
      NOW,
    );
    expect(bad.status).toBe(401);
    const replay = await handleStreamWebhook(
      await signedRequest(event(inputId, "live_input.connected"), NOW - 1000),
      env,
      NOW,
    );
    expect(replay.status).toBe(401);
    expect(await env.RELAY.get(env.RELAY.idFromName(inputId)).status()).toBeNull();
  });

  it("ignores unrelated events", async () => {
    const res = await handleStreamWebhook(await signedRequest(event("wh-3", "live_input.errored")), env, NOW);
    expect(await res.json()).toMatchObject({ action: "ignored" });
  });
});

describe("Stream signed URLs", () => {
  it("mints an RS256 JWT that verifies with the public key and caches it", async () => {
    const pair = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
    // Same shape as POST /stream/keys: jwk is base64 of the JWK JSON.
    const config = JSON.stringify({ id: "key-123", jwk: bytesToBase64(utf8(JSON.stringify(jwk))) });
    const key = parseSigningKey(config);
    const token = await mintStreamToken(key, "input-9", { nowSeconds: NOW, ttlSeconds: 3600 });
    const [h, p, s] = token.split(".") as [string, string, string];
    expect(JSON.parse(new TextDecoder().decode(base64UrlDecode(h)))).toEqual({ alg: "RS256", kid: "key-123" });
    expect(JSON.parse(new TextDecoder().decode(base64UrlDecode(p)))).toMatchObject({
      sub: "input-9",
      kid: "key-123",
      exp: NOW + 3600,
    });
    expect(
      await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pair.publicKey, base64UrlDecode(s), utf8(`${h}.${p}`)),
    ).toBe(true);

    const provider = new StreamManifestUrlProvider("https://customer-abc.cloudflarestream.com", "input-9", config);
    const u1 = await provider.url(NOW * 1000);
    expect(u1).toMatch(/^https:\/\/customer-abc\.cloudflarestream\.com\/[\w-]+\.[\w-]+\.[\w-]+\/manifest\/video\.m3u8$/);
    expect(await provider.url(NOW * 1000 + 60_000)).toBe(u1); // cached
    expect(await provider.url(NOW * 1000 + 3_400_000)).not.toBe(u1); // re-minted near expiry
  });

  it("uses the plain input ID without a signing key", async () => {
    const provider = new StreamManifestUrlProvider("https://customer-abc.cloudflarestream.com", "in1", undefined);
    expect(await provider.url(0)).toBe(liveManifestUrl("https://customer-abc.cloudflarestream.com", "in1"));
    expect(await provider.url(0)).toBe("https://customer-abc.cloudflarestream.com/in1/manifest/video.m3u8");
  });
});
