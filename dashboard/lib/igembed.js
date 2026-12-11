// Read an Instagram post's public embed page and get its direct video link — the
// Node twin of ../../ig_embed.py (keep the two in step). Free, no login; used by
// api/refresh-video.js before falling back to TikHub. Lives outside api/ so Vercel
// doesn't turn it into a function.

const HEADERS = {
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "en-US,en;q=0.9",
  // Without the Sec-Fetch-* headers Instagram answers non-browser clients with a generic error page.
  "sec-fetch-dest": "iframe",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "cross-site",
  "upgrade-insecure-requests": "1",
};

const unescapeHtml = (s) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

// The link sits in a JSON string inside a JS string: decode twice.
function decodeJsJson(raw) {
  try { return JSON.parse(`"${JSON.parse(`"${raw}"`)}"`); } catch (e) {
    return raw.replace(/\\\\\\\//g, "/").replace(/\\\//g, "/").replace(/\\u0026/g, "&");
  }
}

function parse(text) {
  const out = { status: "fetch_failed", videoUrl: null, expires: null, thumbUrl: null };
  if (!text.includes('class="Embed"')) {
    out.status = text.includes("may be broken") ? "unavailable" : "fetch_failed";
    return out;
  }
  let m = text.match(/video_url\\":\\"([^"]*?)\\"/);
  if (m) {
    out.videoUrl = decodeJsJson(m[1]);
    const e = out.videoUrl.match(/[?&]oe=([0-9A-Fa-f]+)/);
    out.expires = e ? parseInt(e[1], 16) : null;
  }
  m = text.match(/<img class="EmbeddedMediaImage"[^>]*?src="([^"]+)"/);
  out.thumbUrl = m ? unescapeHtml(m[1]) : null;
  const media = text.match(/data-media-type="(\w+)"/);
  if (out.videoUrl) out.status = "playable";
  else if (text.includes("WatchOnInstagram")) out.status = "watch_on_instagram";
  else if (media && (media[1] === "GraphImage" || media[1] === "GraphSidecar")) out.status = "image";
  return out;
}

async function fetchEmbed(code) {
  const r = await fetch(`https://www.instagram.com/reel/${encodeURIComponent(code)}/embed/`, { headers: HEADERS });
  return parse(await r.text());
}

module.exports = { parse, fetchEmbed };
