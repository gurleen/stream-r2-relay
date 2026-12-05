#!/usr/bin/env node
/**
 * Local stand-in for Cloudflare Stream Live's HLS output.
 *
 * - Runs ffmpeg to produce a live fMP4 HLS ladder (720p + 360p video, one
 *   separate audio rendition in an audio group, like Stream) with a sliding
 *   window, into demo/.out/hls/.
 * - Serves it at http://localhost:<port>/<inputId>/manifest/video.m3u8, the
 *   same layout as https://customer-<CODE>.cloudflarestream.com/<INPUT_ID>/manifest/video.m3u8.
 * - Sends signed live_input.connected / disconnected webhooks to the relay
 *   Worker (Webhook-Signature, HMAC-SHA256 over "<time>.<body>").
 *
 * Usage: node demo/mock-stream-origin.mjs [--port 8788] [--input demo-input]
 *          [--worker http://localhost:8787] [--secret <webhook secret>] [--ts]
 */
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1]?.startsWith("--") || all[i + 1] === undefined ? "true" : all[i + 1]]);
    return acc;
  }, []),
);
const PORT = Number(args.port ?? 8788);
const INPUT = args.input ?? "demo-input";
const WORKER = args.worker ?? "http://localhost:8787";
const SECRET = args.secret ?? "demo-webhook-secret";
const TS = args.ts === "true";
const here = fileURLToPath(new URL(".", import.meta.url));
const OUT = join(here, ".out", "hls");

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const segExt = TS ? "ts" : "m4s";
const ffArgs = [
  "-hide_banner", "-loglevel", "warning",
  "-re", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30",
  "-re", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
  "-filter_complex", "[0:v]split=2[v1][v2];[v2]scale=640:360[v2o]",
  "-map", "[v1]", "-map", "[v2o]", "-map", "1:a",
  "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-pix_fmt", "yuv420p",
  "-g", "60", "-keyint_min", "60", "-sc_threshold", "0",
  "-b:v:0", "2500k", "-b:v:1", "700k",
  "-c:a", "aac", "-b:a", "128k", "-ac", "2",
  "-f", "hls", "-hls_time", "2", "-hls_list_size", "6",
  "-hls_flags", "delete_segments+independent_segments+program_date_time+temp_file",
  ...(TS ? [] : ["-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4"]),
  "-hls_segment_filename", join(OUT, `r%v_seg_%d.${segExt}`),
  "-master_pl_name", "video.m3u8",
  "-var_stream_map", "v:0,agroup:group_audio v:1,agroup:group_audio a:0,agroup:group_audio,name:audio",
  join(OUT, "r%v.m3u8"),
];
console.log(`[origin] starting ffmpeg (${TS ? "MPEG-TS" : "fMP4"}) -> ${OUT}`);
const ff = spawn("ffmpeg", ffArgs, { stdio: ["ignore", "inherit", "inherit"] });
ff.on("exit", (code) => {
  console.log(`[origin] ffmpeg exited (${code})`);
});

const TYPES = { ".m3u8": "application/vnd.apple.mpegurl", ".m4s": "video/iso.segment", ".mp4": "video/mp4", ".ts": "video/mp2t" };
const prefix = `/${INPUT}/manifest/`;
let requests = 0;
createServer((req, res) => {
  requests++;
  const url = new URL(req.url, "http://x");
  if (!url.pathname.startsWith(prefix)) return res.writeHead(404).end("not found");
  const file = normalize(url.pathname.slice(prefix.length));
  if (file.includes("..") || file.includes("/")) return res.writeHead(404).end("not found");
  const path = join(OUT, file);
  if (!existsSync(path) || !statSync(path).isFile()) return res.writeHead(404).end("not found");
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
  createReadStream(path).pipe(res);
}).listen(PORT, () => console.log(`[origin] serving http://localhost:${PORT}${prefix}video.m3u8`));

async function webhook(type) {
  const body = JSON.stringify({
    name: "mock",
    data: { notification_name: "Stream Live Input", input_id: INPUT, event_type: type, updated_at: new Date().toISOString() },
    ts: Math.floor(Date.now() / 1000),
  });
  const time = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", SECRET).update(`${time}.${body}`).digest("hex");
  try {
    const r = await fetch(`${WORKER}/webhooks/stream`, {
      method: "POST",
      headers: { "content-type": "application/json", "Webhook-Signature": `time=${time},sig1=${sig}` },
      body,
    });
    console.log(`[origin] webhook ${type} -> ${r.status} ${await r.text()}`);
  } catch (e) {
    console.log(`[origin] webhook ${type} failed: ${e.message} (is the Worker running at ${WORKER}?)`);
  }
}

// Wait for the master and a few segments, then announce the stream.
const waitForStream = setInterval(async () => {
  if (!existsSync(join(OUT, "video.m3u8")) || !existsSync(join(OUT, "r0.m3u8"))) return;
  clearInterval(waitForStream);
  await webhook("live_input.connected");
}, 500);

let stopping = false;
async function shutdown() {
  if (stopping) process.exit(1);
  stopping = true;
  console.log(`[origin] stopping (served ${requests} requests)`);
  ff.kill("SIGINT");
  await webhook("live_input.disconnected");
  setTimeout(() => process.exit(0), 500);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
