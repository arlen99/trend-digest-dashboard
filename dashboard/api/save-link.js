// Accepts a shared URL (IG post/reel/audio, TikTok video/sound) from the iOS Shortcut
// and stores it in the Inspiration Links section of Saved.
//
// Each link is its own object at links/<md5(url)>.json — NOT a read-modify-write against
// a single shared state file. A prior version read the whole dashboard-state.json,
// appended to it, and wrote it back; back-to-back saves from the Shortcut raced against
// each other (the second write's read didn't see the first write yet) and silently
// dropped links. Keying each link by hash of its own URL makes saves atomic (a write is
// either fully there or not) and naturally idempotent (re-saving the same URL just
// overwrites its own file, no dedup logic needed).
//
// On save, if TIKHUB_TOKEN is configured, we also pull real metrics (views/likes/
// comments/thumbnail/video/account/caption) the same way the main scrape pipeline does
// (fetch_post_by_url for IG, fetch_one_video for TikTok) — this is a single HTTP call,
// no native deps, so it runs fine in a Vercel Node function. The on-screen text (videoText)
// is NOT OCR'd here: that needs on-device Vision (see tiktok_videotext.py), which can't
// run in this serverless environment. Run `python3 enrich_links.py` locally to backfill
// on-screen text for saved links (same OCR mechanism the weekly pipeline already uses).
//
// PROFILE shares are special-cased: a bare profile URL (instagram.com/<user> or
// tiktok.com/@<user>) doesn't become an Inspiration Link — it queues the handle
// into accountEdits.{igAdd|ttAdd} on the synced state blob, i.e. the same
// "Accounts" watchlist queue the dashboard's Accounts panel uses, which
// apply_account_edits.py folds into accounts.json before each weekly scrape.
//
//   POST   /api/save-link   { url, note? }        -> save/update one link (+ metrics)
//                                                    (profile URL -> queue account add)
//   GET    /api/save-link                          -> list all links
//   DELETE /api/save-link   { url }                -> remove one link
// Auth: X-Edit-Secret header (or ?secret=), same as /api/state.

const crypto = require("crypto");
const r2 = require("../lib/r2");

const PREFIX = "links/";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16 Safari/605.1.15";

// One address per post: drop tracking tails (?igsh=, ?stkn=, utm_…) and spelling
// variants, so sharing the same post twice updates one link instead of adding a
// copy. Keep in step with canonical_url() in links_admin.py.
function canonicalUrl(raw) {
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const path = u.pathname.replace(/\/{2,}/g, "/");
    let m;
    if (host === "instagram.com") {
      if ((m = path.match(/^\/reels?\/audio\/(\d+)/))) return `https://www.instagram.com/reels/audio/${m[1]}/`;
      if ((m = path.match(/^\/(reel|reels|p|tv)\/([A-Za-z0-9_-]+)/))) return `https://www.instagram.com/${m[1] === "reels" ? "reel" : m[1]}/${m[2]}/`;
    }
    if (host === "tiktok.com") {
      if ((m = path.match(/^\/(@[^/]+)\/video\/(\d+)/))) return `https://www.tiktok.com/${m[1]}/video/${m[2]}`;
      if ((m = path.match(/^\/music\/([^/]+)/))) return `https://www.tiktok.com/music/${m[1]}`;
    }
  } catch (e) { /* not a URL: keep as given */ }
  return raw;
}

function keyFor(url) {
  return PREFIX + crypto.createHash("md5").update(url).digest("hex") + ".json";
}

// IG path segments that are site sections, not usernames — a single-segment path
// like /iykezachariah is a PROFILE share (routed to the Accounts watchlist queue,
// not the Inspiration Links list); everything else keeps its existing handling.
const IG_RESERVED = new Set(["p", "reel", "reels", "tv", "stories", "explore", "accounts", "direct", "about", "legal", "web"]);

function parseLink(url) {
  try {
    const u = new URL(url);
    const h = u.hostname.replace("www.", "");
    const p = u.pathname;
    const segs = p.split("/").filter(Boolean);
    if (h === "instagram.com") {
      if (p.includes("/reels/audio/")) return { platform: "ig", type: "audio", label: "IG Audio" };
      if (p.includes("/reel/"))        return { platform: "ig", type: "reel",  label: "IG Reel" };
      if (p.includes("/p/"))           return { platform: "ig", type: "post",  label: "IG Post" };
      if (p.includes("/stories/"))     return { platform: "ig", type: "story", label: "IG Story" };
      if (segs.length === 1 && !IG_RESERVED.has(segs[0]) && /^[A-Za-z0-9._]+$/.test(segs[0]))
        return { platform: "ig", type: "profile", label: "IG Profile", handle: segs[0] };
      return { platform: "ig", type: "post", label: "Instagram" };
    }
    if (h === "tiktok.com" || h === "vm.tiktok.com" || h === "vt.tiktok.com") {
      if (p.includes("/music/")) return { platform: "tt", type: "sound", label: "TikTok Sound" };
      if (p.includes("/video/")) return { platform: "tt", type: "video", label: "TikTok Video" };
      if (segs.length === 1 && segs[0].startsWith("@"))
        return { platform: "tt", type: "profile", label: "TikTok Profile", handle: segs[0].slice(1) };
      return { platform: "tt", type: "video", label: "TikTok" };
    }
    return { platform: "other", type: "link", label: h };
  } catch (e) {
    return { platform: "other", type: "link", label: "Link" };
  }
}

function igCode(url) {
  const m = (url || "").match(/\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : "";
}
function ttId(url) {
  const m = (url || "").match(/\/video\/(\d+)/);
  return m ? m[1] : "";
}
function deep(obj, ...path) {
  let cur = obj;
  for (const k of path) {
    if (cur == null) return undefined;
    cur = cur[k];
  }
  return cur;
}
function deepPlayUrl(o) {
  if (o && typeof o === "object") {
    if (!Array.isArray(o)) {
      const pa = o.play_addr || o.download_addr;
      if (pa && Array.isArray(pa.url_list) && pa.url_list.length) return pa.url_list[0];
      for (const v of Object.values(o)) {
        const r = deepPlayUrl(v);
        if (r) return r;
      }
    } else {
      for (const v of o) {
        const r = deepPlayUrl(v);
        if (r) return r;
      }
    }
  }
  return "";
}
function deepCoverUrl(o) {
  if (o && typeof o === "object" && !Array.isArray(o)) {
    for (const key of ["cover", "origin_cover", "dynamic_cover"]) {
      const c = o[key];
      if (c && Array.isArray(c.url_list) && c.url_list.length) return c.url_list[0];
    }
    for (const v of Object.values(o)) {
      const r = deepCoverUrl(v);
      if (r) return r;
    }
  } else if (Array.isArray(o)) {
    for (const v of o) {
      const r = deepCoverUrl(v);
      if (r) return r;
    }
  }
  return "";
}

async function tikhub(path, token) {
  const r = await fetch("https://api.tikhub.io" + path, {
    headers: { authorization: `Bearer ${token}`, "user-agent": UA, accept: "application/json" },
  });
  if (!r.ok) return null;
  return r.json();
}

async function fetchIgMetrics(url, token) {
  const j = await tikhub(`/api/v1/instagram/v1/fetch_post_by_url?post_url=${encodeURIComponent(url)}`, token);
  const d = (j && j.data) || {};
  if (!d.id) return null;
  const likes = deep(d, "edge_media_preview_like", "count") || 0;
  const comments = deep(d, "edge_media_to_parent_comment", "count") || 0;
  const views = d.video_play_count || d.video_view_count || 0;
  const captionNode = deep(d, "edge_media_to_caption", "edges", 0, "node");
  return {
    account: deep(d, "owner", "username") || "",
    thumbnail: d.thumbnail_src || d.display_url || "",
    video: d.video_url || "",
    views, likes, comments,
    engagement: likes + comments,
    caption: (captionNode && captionNode.text) || "",
    timestamp: d.taken_at_timestamp ? new Date(d.taken_at_timestamp * 1000).toISOString() : "",
  };
}

async function fetchTtMetrics(url, token) {
  const id = ttId(url);
  if (!id) return null;
  const j = await tikhub(`/api/v1/tiktok/app/v3/fetch_one_video?aweme_id=${id}`, token);
  const a = deep(j, "data", "aweme_detail") || deep(j, "data") || {};
  const st = a.statistics || {};
  const likes = st.digg_count || 0;
  const comments = st.comment_count || 0;
  const shares = st.share_count || 0;
  const views = st.play_count || 0;
  return {
    account: deep(a, "author", "unique_id") || deep(a, "author", "uniqueId") || "",
    thumbnail: deepCoverUrl(a.video || {}),
    video: deepPlayUrl(a.video || {}),
    views, likes, comments, shares,
    engagement: likes + comments,
    caption: a.desc || "",
    timestamp: a.create_time ? new Date(a.create_time * 1000).toISOString() : "",
  };
}

// ---- Audio-page shares: resolve the TRACK's title/artist (not a post's metrics) ----
// A shared audio page (instagram.com/reels/audio/<id> or tiktok.com/music/x-<id>) is
// a sound, not a post — fetchIgMetrics/fetchTtMetrics (which look up a post/video)
// return nothing for it. Resolve the track's own metadata so the "Saved" section on
// the Audio Trends page can show a real song title instead of a bare URL.
function igAudioId(url) {
  const m = (url || "").match(/\/reels?\/audio\/(\d+)/);
  return m ? m[1] : "";
}
function ttMusicId(url) {
  const m = (url || "").match(/\/music\/[^/?]*-(\d+)/);
  return m ? m[1] : "";
}

const IG_AUDIO_META_ATTEMPTS = 8;
async function fetchIgAudioMeta(url, token) {
  const audioId = igAudioId(url);
  // fetch_music_posts is a genuinely flaky IG-internal endpoint — empirically it can
  // return an empty payload 7× before resolving (same one download-audio.js retries
  // for the download), so retry persistently. The share just waits; it stays within
  // the function budget download-audio.js already uses (up to 10×3s).
  for (let i = 0; i < IG_AUDIO_META_ATTEMPTS; i++) {
    const j = await tikhub(`/api/v1/instagram/v1/fetch_music_posts?music_url=${encodeURIComponent(url)}`, token);
    const ai = deep(j, "data", "metadata", "music_info", "music_asset_info");
    if (ai && (ai.title || ai.display_artist)) {
      return {
        title: ai.title || "",
        artist: ai.display_artist || "",
        thumbnail: ai.cover_artwork_thumbnail_uri || ai.cover_artwork_uri || "",
        audioId,
      };
    }
    if (i < IG_AUDIO_META_ATTEMPTS - 1) await new Promise((res) => setTimeout(res, 2500));
  }
  return { audioId };  // title unresolved — the row falls back to a generic label
}

async function fetchTtMusicMeta(url, token) {
  const id = ttMusicId(url);
  if (!id) return null;
  const j = await tikhub(`/api/v1/tiktok/app/v3/fetch_music_detail?music_id=${id}`, token);
  const mi = deep(j, "data", "music_info");
  if (!mi) return { audioId: id };
  return {
    title: mi.title || "",
    artist: mi.author || "",
    thumbnail: deep(mi, "cover_large", "url_list", 0) || deep(mi, "cover_medium", "url_list", 0) || deep(mi, "cover_thumb", "url_list", 0) || "",
    audioId: id,
  };
}

// Returns { items, blocked }. `blocked` is true when the store is refusing us
// (403 — bad key or a suspended account) rather than there being no links; the
// client must be able to tell "you have none" from "can't read them right now".
async function listLinks() {
  let objects;
  try {
    objects = await r2.list(r2.priv(), PREFIX);
  } catch (e) {
    if (e.status === 403) return { items: [], blocked: true };
    throw e;
  }
  const items = await Promise.all(objects.map((o) => r2.getJson(r2.priv(), o.key).catch(() => null)));
  return { items: items.filter(Boolean).sort((a, b) => (b.savedAt || "").localeCompare(a.savedAt || "")), blocked: false };
}

async function writeLink(url, patch) {
  // A failed read throws (see getJson) rather than looking like a new link.
  const existing = await r2.getJson(r2.priv(), keyFor(url));
  const { platform, type, label } = parseLink(url);
  const base = existing || { url, platform, type, label, note: "", savedAt: new Date().toISOString() };
  const merged = Object.assign({}, base, patch, { url, updatedAt: new Date().toISOString() });
  try {
    await r2.putJson(r2.priv(), keyFor(url), merged);
  } catch (e) {
    // Surface it — a swallowed failure looks exactly like the save never happening.
    return { ok: false, reason: String(e.message || e).slice(0, 160) };
  }
  return { ok: true, link: merged };
}

// ---- Profile shares -> Accounts watchlist queue ----
// Each share is its OWN blob at account-adds/<platform>_<handle>.json — the same
// atomic pattern links use (see header). Deliberately NOT a read-modify-write of
// the shared state blob: the state blob's public URL serves CDN-cached content
// that can lag a minute-plus behind writes (verified live — ?t= cache-busters
// don't help), so a share landing shortly after dashboard activity would write
// back a stale copy and silently revert bookmarks/dismissals/earlier shares.
// Consumers: apply_account_edits.py folds these into accounts.json before each
// weekly scrape (then deletes them); api/state.js GET merges them into the
// accountEdits it returns so the Accounts panel shows them as pending right away.
const ADDS_PREFIX = "account-adds/";

async function queueAccountAdd(platform, handle) {
  const n = handle.toLowerCase();
  try {
    await r2.putJson(r2.priv(), `${ADDS_PREFIX}${platform}_${n}.json`, { platform, handle: n, sharedAt: new Date().toISOString() });
  } catch (e) {
    // Surface failures instead of claiming success.
    return { queued: false, reason: String(e.message || e).slice(0, 160) };
  }
  return { queued: true };
}

async function deleteLink(url) {
  const pathname = keyFor(url);
  if (!(await r2.list(r2.priv(), pathname)).some((o) => o.key === pathname)) return false;
  await r2.del(r2.priv(), pathname);
  return true;
}

module.exports = async (req, res) => {
  const secret = process.env.EDIT_SECRET;
  const tikhubToken = process.env.TIKHUB_TOKEN;

  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "X-Edit-Secret, Content-Type");

  if (req.method === "OPTIONS") { res.status(200).end(); return; }

  if (!r2.configured() || !secret) {
    res.status(503).json({ error: "backend not configured (set EDIT_SECRET + the R2_* settings in Vercel)" });
    return;
  }

  // Spaces and invisible characters that pasting adds (iPhone Shortcuts especially) are
  // dropped before comparing. A refusal says how many characters arrived — the sender
  // knows what it meant to send, so this shows a stray character without revealing anything.
  const clean = (v) => String(v || "").replace(/[\u200B-\u200D\u2060\uFEFF]/g, "").trim();
  const pass = clean(req.headers["x-edit-secret"] || (req.query && req.query.secret));
  if (pass !== clean(secret)) { res.status(401).json({ error: "unauthorized", received_chars: pass.length }); return; }

  try {
    if (req.method === "GET") {
      const { items, blocked } = await listLinks();
      res.status(200).json({ links: items, blocked });
      return;
    }
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const url = canonicalUrl((body.url || "").trim());
    if (!url) { res.status(400).json({ error: "url required" }); return; }

    if (req.method === "POST") {
      const parsed = parseLink(url);
      // Profile shares go to the Accounts watchlist queue, not Inspiration Links.
      if (parsed.type === "profile" && parsed.handle) {
        const q = await queueAccountAdd(parsed.platform, parsed.handle);
        res.status(q.queued ? 200 : 507).json({
          ok: q.queued, action: "account-add", platform: parsed.platform,
          account: parsed.handle.toLowerCase(), queued: q.queued,
          ...(q.reason ? { error: q.reason } : {}),
        });
        return;
      }
      const { platform } = parsed;
      const isAudioPage = parsed.type === "audio" || parsed.type === "sound";
      let metrics = null;
      // videoText (on-screen OCR from enrich_links.py) is passed straight through in
      // `patch` alongside note — writeLink merges rather than replaces.
      const patch = {};
      // only when sent: a re-share (or the OCR job) must not erase a note already there
      if (typeof body.note === "string") patch.note = body.note.trim();
      if (body.videoText !== undefined) patch.videoText = body.videoText;
      // Distinguishes a link typed into a paste box (this dashboard) from one that
      // arrived via the iOS Shortcut share sheet — surfaced as a badge on audio rows
      // so it's clear the track was manually added rather than shared from the app.
      if (body.source) patch.source = body.source;
      if (tikhubToken && (platform === "ig" || platform === "tt")) {
        try {
          metrics = isAudioPage
            ? (platform === "tt" ? await fetchTtMusicMeta(url, tikhubToken) : await fetchIgAudioMeta(url, tikhubToken))
            : (platform === "ig" ? await fetchIgMetrics(url, tikhubToken) : await fetchTtMetrics(url, tikhubToken));
        } catch (e) { metrics = null; }
      }
      if (metrics) Object.assign(patch, metrics);
      const result = await writeLink(url, patch);
      if (!result.ok) {
        res.status(507).json({ ok: false, error: result.reason });
        return;
      }
      res.status(200).json({ ok: true, link: result.link, enriched: !!metrics });
      return;
    }
    if (req.method === "DELETE") {
      const found = await deleteLink(url);
      res.status(200).json({ ok: true, found });
      return;
    }
    res.status(405).json({ error: "method not allowed" });
  } catch (e) {
    res.status(500).json({ error: String(e).slice(0, 120) });
  }
};

module.exports.canonicalUrl = canonicalUrl;
