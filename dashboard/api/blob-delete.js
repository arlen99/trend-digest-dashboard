// Passphrase-gated: delete a self-hosted reel from R2 and record it as
// "removed" in the synced state so fetch_videos.py doesn't re-download it.
//
//   POST /api/blob-delete   header X-Edit-Secret
//   body: { url: "<reel permalink>" }
//   → { ok: true, freedKB?: number }
//
// Uses the R2_* settings (see ../lib/r2.js) + EDIT_SECRET.

const r2 = require("../lib/r2");

const STATE_PATH = "state/dashboard-state.json";

function igCode(u) { const m = (u || "").match(/\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/); return m ? m[1] : ""; }
function ttId(u)  { const m = (u || "").match(/\/video\/(\d+)/); return m ? m[1] : ""; }

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const secret = process.env.EDIT_SECRET;
  if (!r2.configured() || !secret) { res.status(503).json({ ok: false, reason: "backend not configured" }); return; }
  const pass = req.headers["x-edit-secret"];
  if (pass !== secret) { res.status(401).json({ ok: false, reason: "unauthorized" }); return; }
  if (req.method !== "POST") { res.status(405).json({ ok: false, reason: "method not allowed" }); return; }
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const url = body.url;
    if (!url) { res.status(400).json({ ok: false, reason: "missing_url" }); return; }
    const plat = url.includes("tiktok.com") ? "tiktok" : "instagram";
    const code = plat === "tiktok" ? ttId(url) : igCode(url);
    if (!code) { res.status(400).json({ ok: false, reason: "bad_url" }); return; }
    const pathname = `videos/${plat}_${code}.mp4`;
    const blob = (await r2.list(r2.media(), pathname)).find((o) => o.key === pathname);
    let freedKB = 0;
    if (blob) {
      freedKB = Math.round((blob.size || 0) / 1024);
      await r2.del(r2.media(), pathname);
    }
    // record in state so fetch_videos.py + dashboard hydrate know to skip it
    const state = (await r2.getJson(r2.priv(), STATE_PATH)) || {}; // throws if unreadable — never overwrite blind
    const removed = Array.isArray(state.removedVideos) ? state.removedVideos : [];
    if (!removed.includes(url)) removed.push(url);
    state.removedVideos = removed;
    await r2.putJson(r2.priv(), STATE_PATH, state);
    res.status(200).json({ ok: true, freedKB, foundBlob: !!blob });
  } catch (e) {
    res.status(500).json({ ok: false, reason: String(e).slice(0, 120) });
  }
};
