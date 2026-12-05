/**
 * End to end inside Miniflare: webhook -> RelayDO alarms (fetching from a
 * mocked Stream origin) -> R2 -> edge Worker -> key endpoint -> decrypt.
 */
import { runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signStreamWebhook } from "../src/cloudflare/stream";
import { decryptSegment, importSegmentKey, ivForSequence } from "../src/crypto/aes";
import { getAttr } from "../src/hls/attrs";
import { parseMasterPlaylist, parseMediaPlaylist } from "../src/hls/playlist";
import { call, mint } from "./helpers/env";
import { MockStreamOrigin } from "./helpers/mock-origin";

afterEach(() => vi.restoreAllMocks());

async function webhook(inputId: string, type: string): Promise<Response> {
  const body = JSON.stringify({ data: { input_id: inputId, event_type: type }, ts: Math.floor(Date.now() / 1000) });
  return call("/webhooks/stream", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Webhook-Signature": await signStreamWebhook(env.STREAM_WEBHOOK_SECRET, body, Math.floor(Date.now() / 1000)),
    },
    body,
  });
}

describe("relay end to end", () => {
  it("relays a live stream into R2 and serves it to an authorised viewer", async () => {
    const origin = new MockStreamOrigin({ inputId: "e2e-input" });
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      return url.startsWith(origin.base) ? origin.fetch(url, init) : realFetch(input, init);
    });

    origin.advance(4); // 100..103
    expect((await webhook("e2e-input", "live_input.connected")).status).toBe(200);
    const relay = env.RELAY.get(env.RELAY.idFromName("e2e-input"));
    // Alarms run on their own (POLL_INTERVAL_MS=1000 in tests).
    await vi.waitFor(
      async () => {
        const s = await relay.status();
        expect(s?.masterWritten).toBe(true);
        expect(s?.renditions.every((r) => r.lastSeq === 103)).toBe(true);
      },
      { timeout: 5000, interval: 50 },
    );

    const status = await relay.status();
    expect(status?.status).toBe("running");
    expect(status?.renditions.map((r) => [r.name, r.mediaSequence, r.lastSeq])).toEqual([
      ["a-group-audio-original", 100, 103],
      ["v720p", 100, 103],
      ["v360p", 100, 103],
    ]);

    // Status endpoint (DEV_MODE, no ADMIN_TOKEN).
    const statusRes = await call("/status/e2e-input");
    expect(statusRes.status).toBe(200);

    // Viewer gets a token, loads master, rendition, key and a segment.
    const { token } = await mint("e2e-viewer", "e2e-input");
    const t = encodeURIComponent(token);
    const masterRes = await call(`/live/e2e-input/master.m3u8?t=${t}`);
    expect(masterRes.status).toBe(200);
    const master = parseMasterPlaylist(await masterRes.text());
    expect(master.variants[0]!.uri).toBe(`v720p/index.m3u8?t=${t}`);

    const plRes = await call(`/live/e2e-input/v720p/index.m3u8?t=${t}`);
    const pl = parseMediaPlaylist(await plRes.text());
    expect(pl.mediaSequence).toBe(100);
    const last = pl.segments.at(-1)!;
    expect(last.uri).toBe(`103.m4s?t=${t}`);
    const keyUri = getAttr(last.key!.attrs, "URI")!;
    expect(keyUri).toBe(`/keys/e2e-input?t=${t}`);

    const keyRes = await call(keyUri);
    expect(keyRes.status).toBe(200);
    const key = await importSegmentKey(new Uint8Array(await keyRes.arrayBuffer()));

    const segRes = await call(`/live/e2e-input/v720p/${last.uri}`);
    expect(segRes.status).toBe(200);
    const plain = new Uint8Array(await decryptSegment(key, ivForSequence(103), await segRes.arrayBuffer()));
    expect(plain).toEqual(origin.segmentBytes("r1074573602", 103));

    const init = await call(`/live/e2e-input/v720p/${last.map!.uri}`);
    expect(new Uint8Array(await init.arrayBuffer())).toEqual(origin.initBytes("r1074573602"));

    // Disconnect: the next alarm finds nothing new (grace 0 in tests) and ends the playlists.
    expect((await webhook("e2e-input", "live_input.disconnected")).status).toBe(200);
    await vi.waitFor(async () => expect((await relay.status())?.status).toBe("ended"), { timeout: 5000 });
    const ended = await call(`/live/e2e-input/v720p/index.m3u8?t=${t}`);
    expect(await ended.text()).toContain("#EXT-X-ENDLIST");
    expect(await runDurableObjectAlarm(relay)).toBe(false); // no more alarms
  });
});
