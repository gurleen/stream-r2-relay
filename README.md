# stream-r2-relay

Relays Cloudflare Stream Live's HLS output into R2 segment by segment, writes its own sliding-window playlists, encrypts every segment with AES-128, and serves viewers through a Worker that checks a short-lived token on every request. Stream bills only the relay's pulls (one "viewer" per rendition), so viewer count does not drive cost.

Built from [SPEC.md](SPEC.md). Nothing here has been deployed or run against real Cloudflare services; see [Verify before deploy](#verify-before-deploy).

## Architecture

```
 streamer ──RTMPS/SRT──▶ Stream Live input ──(ABR encode)──▶ Stream HLS origin
                               │                                   ▲
                 live_input.connected/disconnected                 │ GET playlists + segments
                               ▼                                   │ (every ~½ target duration)
                     POST /webhooks/stream ──start/stop──▶ RelayDO (one per live input, alarms)
                                                                   │ AES-128 encrypt, PUT segments,
                                                                   │ then playlists, then master
                                                                   ▼
 viewer (hls.js / AVPlayer) ──▶ Worker /live/<id>/…  ──cache──▶ R2 (via ObjectStore)
                           └──▶ Worker /keys/<id> ──▶ RelayDO (wrapped key) + SessionsDO (sid check)
```

One Worker serves every route; the spec's "webhook Worker" and "edge Worker" are route groups in it. State lives in two Durable Objects:

- `RelayDO`, keyed by the Stream live input ID (which is also our `streamId`). Holds relay state, the wrapped per-stream AES key, and drives the copy loop with alarms.
- `SessionsDO`, keyed by viewer/account ID. Tracks active session IDs and evicts the oldest beyond `MAX_SESSIONS`.

### Relay loop (per alarm)

1. Read Stream's master playlist on start, every 60 s, and after any 404 on a rendition playlist. Video variants and `TYPE=AUDIO` renditions become relay renditions (`v720p`, `a-<group>-<name>`, …). Names are keyed by attributes (bandwidth, resolution, codecs / group, name), not URIs, so a re-minted signed token does not create a "new" rendition.
2. Fetch each rendition playlist and diff against the last copied source media sequence number.
3. For each new segment: GET, AES-128-CBC encrypt the whole segment, PUT to `live/<streamId>/<rendition>/<seq>.<ext>` with `Cache-Control: public, max-age=31536000, immutable`. fMP4 init sections are copied once per distinct `EXT-X-MAP` (URI + BYTERANGE) to `init-<n>.mp4`.
4. Only after all new segments of a rendition are stored, write `live/<streamId>/<rendition>/index.m3u8` (`Cache-Control: no-cache`).
5. Write `live/<streamId>/master.m3u8` once every active rendition playlist exists, and again whenever the rendition set changes.
6. End when Stream's playlists gain `#EXT-X-ENDLIST`, or after `live_input.disconnected` plus `DISCONNECT_GRACE_MS` with no new segments: append `#EXT-X-ENDLIST` and stop scheduling alarms. A `connected` event during the grace period resumes the same playlists.

Poll interval is half the smallest target duration, clamped to 1–2 s (`POLL_INTERVAL_MS` overrides it).

### HLS decisions (RFC 8216)

- **Media sequence numbers are ours.** Each rendition has its own contiguous counter that starts at Stream's first copied number. Our playlist's segments must be numbered consecutively from `EXT-X-MEDIA-SEQUENCE` (§4.3.3.2), so when Stream's numbers jump (relay missed segments, DO restart) or go backwards (new broadcast after a reconnect), our numbers keep counting and the first new segment gets `#EXT-X-DISCONTINUITY`.
- **IV.** Our `EXT-X-KEY` has no `IV` attribute, so players use the media sequence number as a 128-bit big-endian IV (§5.2). The relay encrypts each segment with the IV of *our* sequence number, which is why our own counter matters. Padding is PKCS#7 (WebCrypto AES-CBC). An OpenSSL known-answer vector is in the tests.
- **Init sections stay in the clear.** An `EXT-X-KEY` applies to every `EXT-X-MAP` between it and the next `EXT-X-KEY` (§4.3.2.4), and an encrypted init section would need an explicit `IV` (§4.3.2.5). We avoid both by declaring every `EXT-X-MAP` outside any key's scope: the first `EXT-X-MAP` comes before the first `EXT-X-KEY`; a later one (after a discontinuity) is preceded by `#EXT-X-KEY:METHOD=NONE` and followed by the AES-128 key again. Init sections hold codec setup only, no media.
- **Discontinuity sequence.** When a segment carrying `EXT-X-DISCONTINUITY` slides out of the window, `EXT-X-DISCONTINUITY-SEQUENCE` is incremented (§6.2.2).
- **Carried over from Stream:** `EXTINF` durations exactly as written, `EXT-X-TARGETDURATION` (only ever raised, never lowered, §6.2.1), `EXT-X-PROGRAM-DATE-TIME`, `EXT-X-DISCONTINUITY`, `EXT-X-INDEPENDENT-SEGMENTS`, `EXT-X-VERSION` (raised to what the features need, e.g. 6 for `EXT-X-MAP`).
- **Relative URIs only.** Segments and init sections are file names relative to the rendition playlist; rendition playlists are relative to the master. The key URI is the root-relative `/keys/<streamId>` from the spec, so the delivery hostname can change.
- **Not relayed:** LL-HLS tags (dropped), subtitle renditions, I-frame playlists, sources that are already encrypted (rejected with an error in status).

### Viewer path

- Token: `base64url(JSON{viewerId, streamId, exp, sid}).base64url(HMAC-SHA256)`, default lifetime 5 min. Accepted from cookie `vt` or query `?t=`. `signViewerToken()` / `verifyViewerToken()` live in `src/crypto/viewer-token.ts`; `mintViewerSession()` (`src/edge/edge.ts`) registers the session and signs a token, for the real app to call.
- Every `/live/…` and `/keys/…` request validates signature, expiry, and that the token's `streamId` matches the path.
- Playlist and key requests also check the `sid` against the viewer's `SessionsDO`. Segment requests skip that check so a stream does not cost one DO call per segment per viewer. The result is cached in the isolate for `SESSION_CHECK_TTL_MS` (default 5 s). **Trade-off:** after eviction, a player can keep fetching segments for at most the token lifetime, but it stalls at its next playlist reload once the cached check expires (5 s + one playlist interval), and it cannot fetch the key again. Lowering the token TTL tightens this; checking every segment would close it at the price of a DO request per segment.
- Segments and init sections are served from `caches.default`, falling back to storage. The cache key is the URL with the whole query string removed, so tokens (and cache-busting parameters) don't fragment the cache. Token checks still run on cache hits, because the Worker runs before the cache.
- Playlists are read from storage on each request and sent with `Cache-Control: no-cache, no-store`. When the token came in the query string, every URI in the playlist (segment lines and `URI="…"` attributes, including the key URI) gets `?t=<token>` appended, so native Safari/AVPlayer works without cookies.
- `/keys/<streamId>` returns the raw 16-byte key with `Cache-Control: private, no-store`. Keys are generated per stream by `RelayDO`, wrapped with AES-256-GCM under a key derived (HKDF) from `KEY_ENCRYPTION_SECRET` with the stream ID as associated data, and stored in DO storage. The edge Worker unwraps them and caches the result in memory for 60 s.
- CORS: list player origins in `ALLOWED_ORIGINS` (comma separated). Listed origins get credentials (for cookie mode); `*` allows any origin without credentials.

### Storage

All storage goes through `ObjectStore` (`src/storage/object-store.ts`) with three implementations: `R2ObjectStore` (binding, the default), `S3ObjectStore` (SigV4 via aws4fetch, path-style; selected when `S3_ENDPOINT` is set; works for R2's S3 API, Backblaze B2, and others), and `MemoryObjectStore` for tests. Switching storage is a config change; playlists contain no hostnames.

## Layout

```
src/
  index.ts                 router; exports RelayDO, SessionsDO
  env.ts                   Env bindings/vars
  webhook.ts               POST /webhooks/stream
  cloudflare/stream.ts     ALL Stream-specific formats (see "Verify before deploy")
  relay/engine.ts          relay loop (testable without Durable Objects)
  relay/relay-do.ts        RelayDO: alarms, state, key generation
  relay/state.ts           persisted state types
  sessions/sessions-do.ts  SessionsDO
  edge/edge.ts             viewer auth, playlists/segments, key endpoint, CORS
  hls/                     playlist parser/writer, attribute lists, URI rewriting, media types
  crypto/                  AES-128 segment crypto, key wrapping, viewer tokens, encoding
  storage/                 ObjectStore + R2 / S3 / memory
  dev/player.ts            DEV_MODE demo player page
test/                      Vitest (runs inside workerd via @cloudflare/vitest-pool-workers)
  fixtures/                Stream-style master/media playlists (fMP4, TS, discontinuities, MAP changes)
  helpers/mock-origin.ts   advancing mock Stream origin
demo/                      ffmpeg mock origin + run script
```

## Routes

| Route | Auth | Purpose |
| --- | --- | --- |
| `POST /webhooks/stream` | Stream webhook signature | `live_input.connected` starts the relay, `live_input.disconnected` stops it |
| `GET /live/<streamId>/master.m3u8`, `…/<rendition>/index.m3u8` | token + session | playlists |
| `GET /live/<streamId>/<rendition>/<seq>.<ext>`, `…/init-<n>.mp4` | token | segments, init sections |
| `GET /keys/<streamId>` | token + session | AES-128 key |
| `GET /status/<streamId>` | `Authorization: Bearer $ADMIN_TOKEN` (or open in DEV_MODE) | relay health: status, per-rendition `lastPlaylistWriteAt`, `playlistAgeMs`, sequence numbers, errors |
| `POST /auth/token` | DEV_MODE only | mint a viewer token (`{viewerId, streamId, ttlSeconds?}`), also sets the `vt` cookie |
| `POST /dev/relay/<id>/start` / `stop` | DEV_MODE only | drive the relay without webhooks |
| `GET /dev/player` | DEV_MODE only | hls.js demo page |

## Config

`wrangler.toml` vars (defaults in brackets) and secrets:

| Name | Kind | |
| --- | --- | --- |
| `STREAM_CUSTOMER_CODE` | var | `customer-<CODE>.cloudflarestream.com` |
| `STREAM_ORIGIN_BASE` | var, optional | override the Stream origin (local mock) |
| `STREAM_SIGNING_KEY` | secret, optional | JSON from `POST /accounts/{id}/stream/keys` (`{"id": …, "jwk": …}`); enables signed manifest URLs |
| `STREAM_WEBHOOK_SECRET` | secret | webhook signing secret / Notifications secret |
| `VIEWER_TOKEN_SECRET` | secret | viewer token HMAC key |
| `KEY_ENCRYPTION_SECRET` | secret | wraps per-stream AES keys in DO storage. Changing it makes existing streams' keys unreadable |
| `WINDOW_SEGMENTS` [8] | var | segments per playlist |
| `MAX_SESSIONS` [1] | var | concurrent sessions per viewer |
| `VIEWER_TOKEN_TTL_S` [300] | var | dev minting default |
| `SESSION_CHECK_TTL_MS` [5000] | var | in-isolate cache of session checks |
| `DISCONNECT_GRACE_MS` [30000] | var | keep polling after disconnect |
| `POLL_INTERVAL_MS` | var, optional | fixed alarm interval |
| `ALLOWED_ORIGINS` | var, optional | CORS origins |
| `ADMIN_TOKEN` | secret, optional | protects `/status` |
| `DEV_MODE` ["false"] | var | enables `/auth/token`, `/dev/*`, open `/status` |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | optional | use the S3 API instead of the R2 binding |

## Setup and tests

```sh
pnpm install          # Node 20+; allows esbuild/workerd build scripts via package.json
pnpm test             # Vitest inside workerd (Miniflare), no network
pnpm typecheck        # tsc --noEmit
```

Tests cover: playlist parse/write round-trips of the fixtures; the relay against an advancing mock origin (segments before playlists, master last, window sliding, contiguous sequence numbers, ENDLIST on source end and on stop, discontinuity on gaps / DO eviction / source reset, discontinuity-sequence bump, master re-read on 404 and rendition removal, 5xx retry without skipping); AES-128 IV rule, OpenSSL known-answer vector and round-trip; key wrapping; viewer tokens; the edge (missing / expired / wrong-stream / bad-signature tokens, token-free cache keys, cache HIT for another viewer, cookie vs query, key endpoint, eviction); webhook signatures (valid / invalid / tampered / replayed / Notifications secret); signed-URL JWTs; S3 SigV4 requests; and one end-to-end test (signed webhook → RelayDO alarms → R2 → edge → key → decrypt equals source bytes).

## Local demo

Requires ffmpeg. Runs entirely on your machine.

```sh
pnpm demo            # fMP4 (like Stream); `bash demo/run-demo.sh --ts` for MPEG-TS
```

This starts `wrangler dev` (local Miniflare, local R2 and DO storage under `demo/.out/state`) with `STREAM_ORIGIN_BASE=http://localhost:8788`, then `demo/mock-stream-origin.mjs`, which runs ffmpeg to produce a live 720p + 360p + separate-audio HLS ladder, serves it with Stream's URL layout, and sends a signed `live_input.connected` webhook. Open <http://localhost:8787/dev/player>, keep stream ID `demo-input`, and press play (the page loads hls.js from jsDelivr). Ctrl-C stops ffmpeg, sends `live_input.disconnected`, and the playlists get `#EXT-X-ENDLIST` after the 5 s demo grace period.

Checked during the build: both fMP4 and TS modes relay correctly; a downloaded segment decrypted with `openssl enc -d -aes-128-cbc` using the key from `/keys/demo-input` and IV = sequence number parses with ffprobe (1280x720 H.264); hls.js 1.x in headless Chrome played 720p with the token in the query string and in the cookie.

## Deploy (when credentials exist)

1. Create the R2 bucket (`stream-live` or change `bucket_name`), attach a custom domain, and route the Worker on that domain (`caches.default` does nothing on `workers.dev`).
2. `wrangler secret put` for `STREAM_WEBHOOK_SECRET`, `VIEWER_TOKEN_SECRET`, `KEY_ENCRYPTION_SECRET`, and optionally `STREAM_SIGNING_KEY`, `ADMIN_TOKEN`. Set `STREAM_CUSTOMER_CODE` and `DEV_MODE = "false"`.
3. `wrangler deploy`. The `v1` migration creates both Durable Object classes (SQLite-backed).
4. Point Stream's live input events at `https://<domain>/webhooks/stream` (see item 1 below) using the same secret.
5. Add an R2 lifecycle rule to delete `live/` objects after the retention you want. The relay never deletes old segments, which keeps a VOD replay possible.
6. Monitor `GET /status/<streamId>`: alert when `playlistAgeMs` exceeds about 3 target durations while `status` is `running`.
7. Test with OBS (start, stop, reconnect mid-stream, bitrate change) and with hls.js, Safari/iOS, ExoPlayer, and a TV app before launch.

## Cost notes

From the design doc, for 4 renditions and 4 s segments:

- Stream: ingest and encoding free; the relay's pulls are billed as delivered minutes, $1 per 1,000 minutes, so about $0.24 per broadcast hour regardless of audience.
- R2: about 2 Class A PUTs per rendition per segment (segment + playlist), so 8 PUTs every 4 s ≈ 7,200/hour ($4.50/M after 1M free per month). Viewer reads are mostly cache hits; egress is free.
- Workers: one invocation per viewer request (a viewer makes about 1,800/hour at 4 s segments), $0.30/M after 10M included. Workers Paid ($5/month) is needed for Durable Objects.
- Durable Objects: one alarm per 1–2 s per live stream (1,800–3,600 requests/hour) plus a SessionsDO call per playlist/key request per viewer, reduced by the 5 s in-isolate cache.
- Example from the design doc: a 2-hour event, 500 viewers ≈ $0.55, versus about $60 served straight from Stream. Break-even is the fifth viewer.

## Verify before deploy

These could not be checked without Cloudflare access. Everything Stream-specific is isolated in `src/cloudflare/stream.ts`.

1. **How live input events arrive.** The spec asks for Stream's `Webhook-Signature` (`time=<unix>,sig1=<hex HMAC-SHA256 of "<time>.<raw body>">`), which is implemented with a 5-minute replay window. My understanding is that `live_input.connected/disconnected` are delivered by Cloudflare *Notifications* webhooks instead, which send the secret in a `cf-webhook-auth` header with no signature. Both are accepted; for Notifications, replay protection relies only on the body's `ts`. Confirm which one Stream uses for live inputs and drop the other.
2. **Webhook payload shape.** Parsed as `{data: {input_id, event_type: "live_input.connected" | "live_input.disconnected" | "live_input.errored"}, ts}` (also flat `{input_id, event_type}`). `errored` is logged and ignored.
3. **Manifest URL.** `https://customer-<CODE>.cloudflarestream.com/<INPUT_ID>/manifest/video.m3u8`. Check that the live input ID (not a per-broadcast video UID) works for the whole broadcast, and what happens to it after a reconnect.
4. **Signed URLs.** Self-signed RS256 JWT `{alg, kid}` / `{sub: <input ID>, kid, exp, nbf}` replacing the ID in the path, using the JWK from `POST /stream/keys`. Confirm that `sub` may be a live input ID, and that variant and segment URIs in a signed manifest are relative (the relay resolves every URI against the playlist it came from, so token-in-path URIs work if they are).
5. **Stream's playlist details.** Fixtures are modelled on Stream (fMP4 with `EXT-X-MAP`, separate audio group, relative variant URIs, `EXT-X-PROGRAM-DATE-TIME`), not captured from it. Check: TS or fMP4, LL-HLS tags present (the relay drops them), sequence-number behaviour on reconnect (a backward jump larger than the window is treated as a new broadcast; smaller backward steps are treated as a stale cached playlist and ignored), and whether variant attributes stay stable across master re-reads (they drive rendition naming).
6. **Player behaviour.** hls.js was tested with clear init sections and AES-128 segments. The `#EXT-X-KEY:METHOD=NONE` → `#EXT-X-MAP` → `#EXT-X-KEY:METHOD=AES-128` sequence (only written when the init section changes mid-window) is RFC-correct but not browser-tested; Safari/AVPlayer and ExoPlayer are untested.
7. **Durable Object limits.** Each alarm makes about renditions × (1 + new segments) subrequests plus the same number of R2 writes. Fine for 4–5 renditions at 1–2 s polls; watch it with larger ladders (the design doc suggests one DO per rendition if needed).
8. **Billing.** The cost model assumes Stream counts the relay's segment fetches as delivered minutes. Confirm on the Stream Analytics page after a test broadcast.
9. **Toolchain.** `@cloudflare/vitest-pool-workers` (named in the spec) is deprecated and renamed `@cloudflare/vitest-plugin`; 0.23.0 is used here. Its bundled workerd only supports compatibility dates up to 2026-08-22, so `compatibility_date` is pinned to `2026-08-15`. Bump both together.

## Not in the MVP

LL-HLS, DRM, watermarking, self-hosted ingest fallback, analytics. Also not done: HTTP Range requests on the edge, subtitle renditions, key rotation within a stream, deleting old segments (use a lifecycle rule), and a real token-issuing app (`POST /auth/token` is a dev stub; the app should call `mintViewerSession()` or sign compatible tokens and let the edge register the `sid` on first use).
