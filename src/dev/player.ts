/** DEV_MODE-only demo player page (hls.js from a CDN). */
export const PLAYER_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>stream-r2-relay demo player</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body { font: 14px/1.4 system-ui, sans-serif; margin: 24px; max-width: 960px; }
  video { width: 100%; background: #000; }
  fieldset { margin-bottom: 12px; }
  label { margin-right: 12px; }
  pre { background: #f4f4f4; padding: 8px; overflow: auto; max-height: 320px; font-size: 12px; }
</style>
</head>
<body>
<h1>stream-r2-relay demo player</h1>
<fieldset>
  <label>Stream ID <input id="stream" value="demo-input"></label>
  <label>Viewer ID <input id="viewer" value="viewer-1"></label>
  <label><input type="radio" name="mode" value="query" checked> token in ?t=</label>
  <label><input type="radio" name="mode" value="cookie"> token in cookie</label>
  <button id="play">Get token and play</button>
</fieldset>
<video id="video" controls muted playsinline></video>
<p id="msg"></p>
<h3>Relay status</h3>
<pre id="status"></pre>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js"></script>
<script>
const $ = (id) => document.getElementById(id);
let hls;
async function play() {
  const streamId = $("stream").value, viewerId = $("viewer").value;
  const mode = document.querySelector("input[name=mode]:checked").value;
  const res = await fetch("/auth/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ streamId, viewerId }),
    credentials: "same-origin",
  });
  if (!res.ok) { $("msg").textContent = "token mint failed: " + res.status; return; }
  const { token, sid, exp } = await res.json();
  $("msg").textContent = "session " + sid + ", token expires " + new Date(exp * 1000).toLocaleTimeString();
  const src = "/live/" + streamId + "/master.m3u8" + (mode === "query" ? "?t=" + encodeURIComponent(token) : "");
  if (hls) hls.destroy();
  if (window.Hls && Hls.isSupported()) {
    hls = new Hls({ xhrSetup: (xhr) => { xhr.withCredentials = mode === "cookie"; } });
    hls.on(Hls.Events.ERROR, (_e, d) => { if (d.fatal) $("msg").textContent = "hls.js fatal: " + d.details; });
    hls.loadSource(src);
    hls.attachMedia($("video"));
  } else {
    $("video").src = src; // Safari native HLS
  }
  $("video").play().catch(() => {});
}
$("play").onclick = play;
setInterval(async () => {
  const r = await fetch("/status/" + $("stream").value);
  $("status").textContent = r.ok ? JSON.stringify(await r.json(), null, 2) : "status " + r.status;
}, 2000);
</script>
</body>
</html>
`;
