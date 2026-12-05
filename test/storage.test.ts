import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { R2ObjectStore } from "../src/storage/r2";
import { S3ObjectStore } from "../src/storage/s3";

describe("R2ObjectStore", () => {
  it("puts and gets with HTTP metadata", async () => {
    const store = new R2ObjectStore(env.BUCKET);
    await store.put("live/s/v/1.ts", new Uint8Array([1, 2, 3]), {
      contentType: "video/mp2t",
      cacheControl: "public, max-age=31536000, immutable",
    });
    const got = await store.get("live/s/v/1.ts");
    expect(got?.contentType).toBe("video/mp2t");
    expect(got?.cacheControl).toBe("public, max-age=31536000, immutable");
    expect(new Uint8Array(await new Response(got!.body).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    await store.delete("live/s/v/1.ts");
    expect(await store.get("live/s/v/1.ts")).toBeNull();
  });
});

describe("S3ObjectStore", () => {
  it("signs path-style requests with SigV4 and maps 404 to null", async () => {
    const seen: Request[] = [];
    const objects = new Map<string, { body: ArrayBuffer; headers: Headers }>();
    const fakeS3: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      seen.push(req.clone());
      const path = new URL(req.url).pathname;
      if (req.method === "PUT") {
        objects.set(path, { body: await req.arrayBuffer(), headers: req.headers });
        return new Response(null, { status: 200 });
      }
      if (req.method === "GET") {
        const o = objects.get(path);
        if (!o) return new Response("NoSuchKey", { status: 404 });
        return new Response(o.body, {
          headers: {
            "content-type": o.headers.get("content-type")!,
            "cache-control": o.headers.get("cache-control")!,
            etag: '"abc"',
          },
        });
      }
      return new Response(null, { status: 204 });
    };
    const store = new S3ObjectStore({
      endpoint: "https://acct.r2.cloudflarestorage.com/",
      bucket: "stream-live",
      accessKeyId: "AKID",
      secretAccessKey: "SECRET",
      fetch: fakeS3,
    });
    await store.put("live/s1/v720p/index.m3u8", "#EXTM3U\n", {
      contentType: "application/vnd.apple.mpegurl",
      cacheControl: "no-cache",
    });
    const put = seen[0]!;
    expect(put.method).toBe("PUT");
    expect(put.url).toBe("https://acct.r2.cloudflarestorage.com/stream-live/live/s1/v720p/index.m3u8");
    expect(put.headers.get("authorization")).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=.*, Signature=[0-9a-f]{64}$/,
    );
    // aws4fetch sends UNSIGNED-PAYLOAD for s3 (accepted by R2 and B2).
    expect(put.headers.get("x-amz-content-sha256")).toMatch(/^([0-9a-f]{64}|UNSIGNED-PAYLOAD)$/);

    const got = await store.get("live/s1/v720p/index.m3u8");
    expect(await new Response(got!.body).text()).toBe("#EXTM3U\n");
    expect(got!.cacheControl).toBe("no-cache");
    expect(got!.etag).toBe('"abc"');
    expect(await store.get("missing")).toBeNull();
    await store.delete("live/s1/v720p/index.m3u8");
    expect(seen.at(-1)!.method).toBe("DELETE");
  });
});
