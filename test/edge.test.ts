import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { generateSegmentKey } from "../src/crypto/aes";
import { wrapKey } from "../src/crypto/key-wrap";
import { clearEdgeCaches } from "../src/edge/edge";
import { BASE, call, mint, token } from "./helpers/env";

const PLAYLIST = [
  "#EXTM3U",
  "#EXT-X-VERSION:6",
  "#EXT-X-TARGETDURATION:4",
  "#EXT-X-MEDIA-SEQUENCE:100",
  '#EXT-X-MAP:URI="init-0.mp4"',
  '#EXT-X-KEY:METHOD=AES-128,URI="/keys/STREAM"',
  "#EXTINF:4.000,",
  "100.m4s",
  "",
].join("\n");

async function seed(streamId: string): Promise<void> {
  await env.BUCKET.put(`live/${streamId}/v720p/index.m3u8`, PLAYLIST.replace("STREAM", streamId), {
    httpMetadata: { contentType: "application/vnd.apple.mpegurl", cacheControl: "no-cache" },
  });
  await env.BUCKET.put(`live/${streamId}/v720p/100.m4s`, new Uint8Array([9, 9, 9]), {
    httpMetadata: { contentType: "video/iso.segment", cacheControl: "public, max-age=31536000, immutable" },
  });
}

async function seedKey(streamId: string): Promise<Uint8Array> {
  const raw = generateSegmentKey();
  const wrapped = await wrapKey(env.KEY_ENCRYPTION_SECRET, streamId, raw);
  const stub = env.RELAY.get(env.RELAY.idFromName(streamId));
  await runInDurableObject(stub, async (_instance, state) => {
    await state.storage.put("wrappedKey", wrapped);
  });
  return raw;
}

beforeEach(() => clearEdgeCaches());

describe("edge: token validation", () => {
  it("rejects a missing token", async () => {
    await seed("s-missing");
    const res = await call("/live/s-missing/v720p/index.m3u8");
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("missing");
  });

  it("rejects an expired token", async () => {
    await seed("s-exp");
    const t = await token({ streamId: "s-exp", exp: Math.floor(Date.now() / 1000) - 1 });
    const res = await call(`/live/s-exp/v720p/100.m4s?t=${t}`);
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("expired");
  });

  it("rejects a token for another stream", async () => {
    await seed("s-a");
    const t = await token({ streamId: "s-b" });
    expect((await call(`/live/s-a/v720p/index.m3u8?t=${t}`)).status).toBe(403);
    expect((await call(`/live/s-a/v720p/100.m4s?t=${t}`)).status).toBe(403);
    expect((await call(`/keys/s-a?t=${t}`)).status).toBe(403);
  });

  it("rejects a token signed with another secret", async () => {
    await seed("s-sig");
    const { signViewerToken } = await import("../src/crypto/viewer-token");
    const t = await signViewerToken("not-the-secret", {
      viewerId: "v",
      streamId: "s-sig",
      sid: "x",
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    expect((await call(`/live/s-sig/v720p/index.m3u8?t=${t}`)).status).toBe(401);
  });

  it("rejects path traversal and bad stream IDs", async () => {
    const t = await token({ streamId: "s1" });
    expect((await call(`/live/s1/..%2F..%2Fsecret?t=${t}`)).status).toBe(404);
    expect((await call(`/live/s1/a/b/c.m4s?t=${t}`)).status).toBe(404);
    expect((await call(`/live/bad.id/x.m3u8?t=${t}`)).status).toBe(404);
  });
});

describe("edge: playlists", () => {
  it("serves playlists uncached and rewrites URIs to carry ?t= when the token came by query", async () => {
    await seed("s-pl");
    const t = await token({ streamId: "s-pl" });
    const res = await call(`/live/s-pl/v720p/index.m3u8?t=${encodeURIComponent(t)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
    expect(res.headers.get("cache-control")).toContain("no-cache");
    const body = await res.text();
    expect(body).toContain(`\n100.m4s?t=${encodeURIComponent(t)}\n`);
    expect(body).toContain(`URI="init-0.mp4?t=${encodeURIComponent(t)}"`);
    expect(body).toContain(`URI="/keys/s-pl?t=${encodeURIComponent(t)}"`);
  });

  it("does not rewrite when the token came by cookie", async () => {
    await seed("s-ck");
    const t = await token({ streamId: "s-ck" });
    const res = await call("/live/s-ck/v720p/index.m3u8", { headers: { cookie: `foo=1; vt=${t}` } });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("\n100.m4s\n");
    expect(body).not.toContain("?t=");
  });

  it("returns 404 for playlists that do not exist", async () => {
    const t = await token({ streamId: "s-none" });
    expect((await call(`/live/s-none/master.m3u8?t=${t}`)).status).toBe(404);
  });
});

describe("edge: segments and cache", () => {
  it("strips the token from the cache key so viewers share cache entries", async () => {
    await seed("s-cache");
    const t1 = await token({ streamId: "s-cache", viewerId: "alice" });
    const t2 = await token({ streamId: "s-cache", viewerId: "bob" });

    const first = await call(`/live/s-cache/v720p/100.m4s?t=${t1}`);
    expect(first.status).toBe(200);
    expect(first.headers.get("x-relay-cache")).toBe("MISS");
    expect(first.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(new Uint8Array([9, 9, 9]));

    // Stored under the bare URL, without ?t=.
    const entry = await caches.default.match(`${BASE}/live/s-cache/v720p/100.m4s`);
    expect(entry).toBeDefined();
    expect(new Uint8Array(await entry!.arrayBuffer())).toEqual(new Uint8Array([9, 9, 9]));

    const second = await call(`/live/s-cache/v720p/100.m4s?t=${t2}&cachebust=1`);
    expect(second.status).toBe(200);
    expect(second.headers.get("x-relay-cache")).toBe("HIT");
  });

  it("still validates the token on cache hits", async () => {
    await seed("s-hit");
    const t = await token({ streamId: "s-hit" });
    await call(`/live/s-hit/v720p/100.m4s?t=${t}`);
    expect((await call("/live/s-hit/v720p/100.m4s")).status).toBe(401);
  });
});

describe("edge: key endpoint and sessions", () => {
  it("returns the 16-byte key with private, no-store for a valid session", async () => {
    const raw = await seedKey("s-key");
    const { token: t } = await mint("viewer-key", "s-key");
    const res = await call(`/keys/s-key?t=${t}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(raw);
  });

  it("requires a token and returns 404 for unknown streams", async () => {
    await seedKey("s-key2");
    expect((await call("/keys/s-key2")).status).toBe(401);
    const t = await token({ streamId: "s-unknown" });
    expect((await call(`/keys/s-unknown?t=${t}`)).status).toBe(404);
  });

  it("rejects an evicted session on key and playlist requests", async () => {
    await seed("s-evict");
    await seedKey("s-evict");
    const a = await mint("viewer-evict", "s-evict");
    expect((await call(`/keys/s-evict?t=${a.token}`)).status).toBe(200);
    expect((await call(`/live/s-evict/v720p/index.m3u8?t=${a.token}`)).status).toBe(200);

    // A second login (MAX_SESSIONS=1) evicts the first.
    const b = await mint("viewer-evict", "s-evict");
    expect((await call(`/keys/s-evict?t=${b.token}`)).status).toBe(200);

    const key = await call(`/keys/s-evict?t=${a.token}`);
    expect(key.status).toBe(403);
    expect(await key.text()).toContain("revoked");
    expect((await call(`/live/s-evict/v720p/index.m3u8?t=${a.token}`)).status).toBe(403);
    // Documented trade-off: segment requests skip the session check.
    expect((await call(`/live/s-evict/v720p/100.m4s?t=${a.token}`)).status).toBe(200);
  });

  it("registers sessions from externally minted tokens and enforces the limit", async () => {
    await seedKey("s-ext");
    const t1 = await token({ streamId: "s-ext", viewerId: "ext", sid: "sid-1" });
    expect((await call(`/keys/s-ext?t=${t1}`)).status).toBe(200);
    const t2 = await token({ streamId: "s-ext", viewerId: "ext", sid: "sid-2" });
    expect((await call(`/keys/s-ext?t=${t2}`)).status).toBe(200);
    expect((await call(`/keys/s-ext?t=${t1}`)).status).toBe(403);
    // An evicted sid cannot come back.
    expect((await call(`/keys/s-ext?t=${t1}`)).status).toBe(403);
  });
});
