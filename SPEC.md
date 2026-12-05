# Stream Live → R2 relay: build spec (MVP)

## Goal

Streamers push RTMPS/SRT to a Cloudflare Stream Live input. Stream encodes an ABR ladder (free). A relay copies Stream's live HLS output into R2, segment by segment, and writes our own playlists. Viewers play from R2 behind Cloudflare's cache, with per-request token auth and AES-128 segment encryption. Stream bills only the relay's pulls (one "viewer" per rendition), so viewer count does not drive cost.

## Stack

- TypeScript, Cloudflare Workers + Durable Objects, R2, Wrangler.
- pnpm workspace or a single Wrangler project; keep it simple.
- Vitest with `@cloudflare/vitest-pool-workers` for tests.
- No real Cloudflare credentials are available during the build. Everything must be testable locally with mocks/fixtures (Miniflare). Do not deploy.

## Components

### 1. `relay` Durable Object (one instance per Stream live input ID)

Lifecycle:
- Started by the webhook Worker on Stream's `live_input.connected` event; stopped on `live_input.disconnected` or when the source playlist gains `#EXT-X-ENDLIST`.
- Uses DO alarms: fire every ~half a target duration (default 1–2 s).

Loop per alarm:
1. On first run, fetch the master playlist `https://customer-<CODE>.cloudflarestream.com/<INPUT_ID>/manifest/video.m3u8`, parse variant playlists (BANDWIDTH, RESOLUTION, CODECS, AUDIO groups / `#EXT-X-MEDIA`). Re-read the master every 60 s and on any 404.
2. Fetch each rendition playlist. Diff against the last seen `#EXT-X-MEDIA-SEQUENCE` to find new segments.
3. For each new segment: GET it, AES-128-CBC encrypt the whole segment bytes (per-stream key, IV = media sequence number as 16-byte big-endian, per HLS spec), PUT to R2 at `live/<streamId>/<rendition>/<seq>.<ext>` with `Cache-Control: public, max-age=31536000, immutable`.
4. fMP4: copy `#EXT-X-MAP` init segments once per rendition (re-copy if the URI changes). Init segments are NOT encrypted with whole-segment AES-128 in a way that breaks parsing — verify the HLS spec rule for EXT-X-MAP with METHOD=AES-128 and implement correctly (init segment is encrypted with the same key if EXT-X-KEY precedes EXT-X-MAP; follow RFC 8216 §4.3.2.5).
5. Only after all new segments are in R2, write the rendition playlist: sliding window (default 8 segments), correct `#EXT-X-MEDIA-SEQUENCE`, carry over `#EXT-X-TARGETDURATION`, `#EXT-X-VERSION`, `#EXT-X-MAP`, `#EXT-X-DISCONTINUITY`, `#EXT-X-PROGRAM-DATE-TIME` exactly; add `#EXT-X-KEY:METHOD=AES-128,URI="/keys/<streamId>"` ; relative URIs only; `Cache-Control: no-cache`.
6. Write the master playlist once (and on rendition-set change), relative URIs.
7. On end: append `#EXT-X-ENDLIST`, stop alarms. On restart/gap: resume from Stream's current window; insert `#EXT-X-DISCONTINUITY` if sequence numbers jump.
- Optional Stream signed URLs: if `STREAM_SIGNING_KEY` is set, mint tokens per Stream docs before fetching.
- Health: store `lastPlaylistWriteAt` per rendition; expose `GET /status/<streamId>`.

### 2. `webhook` Worker route

- `POST /webhooks/stream`: verify Stream's `Webhook-Signature` header (HMAC-SHA256, per Stream docs), then start/stop the relay DO.

### 3. `edge` Worker (viewer path)

- Routes: `/live/<streamId>/...` (playlists and segments) and `/keys/<streamId>`.
- Viewer token: HMAC-SHA256 signed, short-lived (default 5 min), payload `{viewerId, streamId, exp, sid}`. Accept via cookie `vt` or `?t=` query.
- Every request: validate token (streamId must match path), then serve from `caches.default` / R2 with the token stripped from the cache key. Playlists: no-cache; segments: long cache.
- If token arrives via query, rewrite URIs in served playlists to carry `?t=` so native Safari players work.
- `/keys/<streamId>`: validate token + session, return the 16-byte AES key, `Cache-Control: private, no-store`.
- `POST /auth/token` stub: the real app will mint tokens; provide a dev-only minting endpoint behind a `DEV_MODE` var and a small `signViewerToken()` library function.

### 4. `sessions` Durable Object (one per account/viewerId)

- Tracks active session IDs (`sid`); max concurrent sessions configurable (default 1). New session evicts the oldest; edge Worker rejects evicted `sid`s (cache the check briefly to avoid a DO call per segment — e.g. check on playlist + key requests only, document the trade-off).

### 5. Storage abstraction

- All R2 access goes through a small `ObjectStore` interface with an R2-binding implementation and an S3-API implementation (aws4fetch), so storage can move to B2/other S3 later (exit plan). Playlists use relative URIs.

## Config (wrangler vars/secrets)

`STREAM_CUSTOMER_CODE`, `STREAM_SIGNING_KEY?`, `STREAM_WEBHOOK_SECRET`, `VIEWER_TOKEN_SECRET`, `KEY_ENCRYPTION_SECRET` (wraps per-stream AES keys stored in DO storage), `WINDOW_SEGMENTS=8`, `MAX_SESSIONS=1`, `DEV_MODE`.

## Tests (required)

- Playlist parser/writer round-trips real-world fixtures (TS and fMP4, with discontinuities, with EXT-X-MAP, master with audio groups). Create realistic fixtures modelled on Stream's output.
- Relay: with a mocked Stream origin serving advancing playlists, asserts segments are written before playlists, window slides, sequence numbers correct, ENDLIST on finish, discontinuity on gap, master re-read on 404.
- Encryption: encrypt then decrypt with IV rule matches; decrypted bytes equal source.
- Edge: rejects missing/expired/wrong-stream tokens; strips token from cache key; key endpoint requires valid session; evicted session rejected.
- Webhook signature verification (valid / invalid / replayed timestamp).

## Deliverables

- Working code + tests passing (`pnpm test`), `wrangler.toml` with bindings, README with architecture, setup, deploy steps, cost notes, and a local demo script (e.g. ffmpeg generating a test HLS stream served by a local mock "Stream" origin, relayed into Miniflare R2, played via hls.js page).
- Small, focused commits.

## Out of scope for MVP

LL-HLS, DRM, watermarking, self-hosted ingest fallback, analytics, a real app/UI beyond a demo player page.
