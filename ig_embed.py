#!/usr/bin/env python3
"""
Read an Instagram post's public embed page (https://www.instagram.com/reel/<code>/embed/)
without a browser or a login, and get the post's direct video link from it.

Most reels can then play straight from Instagram's video servers ("stream"), so
fetch_videos.py stores nothing for them. The link is signed and expires after
about 32-36 hours; dashboard/api/refresh-video.js fetches a fresh one the same way
(dashboard/lib/igembed.js is the Node twin of this file — keep the two in step).

Ported from trend-digest-dashboard/igembed.py. Checked 2026-12-11: from this Mac
and from a GitHub cloud runner, 8 of 12 board reels were playable, 4 were
"Watch on Instagram" (Instagram plays those only on its own site, so they are
still downloaded), and the video link played from another site's page.

fetch(code) -> {"status": playable | watch_on_instagram | image | unavailable | fetch_failed,
                "video_url": str|None, "expires": unix time|None, "thumb_url": str|None}
"""
import html as htmllib
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36"
# Without the Sec-Fetch-* headers Instagram answers non-browser clients with a generic error page.
HEADERS = {
    "User-Agent": UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Sec-Fetch-Dest": "iframe",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "cross-site",
    "Upgrade-Insecure-Requests": "1",
}
STREAM_HOSTS = ("cdninstagram.com", "fbcdn.net")


def is_stream(video):
    """Is this a direct Instagram video link (not a copy we host)?"""
    host = urllib.parse.urlparse(video or "").netloc.lower()
    return any(host == h or host.endswith("." + h) for h in STREAM_HOSTS)


def _decode_js_json(raw):
    """The link sits in a JSON string inside a JS string: decode twice."""
    try:
        return json.loads('"%s"' % json.loads('"%s"' % raw))
    except ValueError:
        return raw.replace("\\\\\\/", "/").replace("\\/", "/").replace("\\u0026", "&")


def parse(text):
    out = {"status": "fetch_failed", "video_url": None, "expires": None, "thumb_url": None}
    if 'class="Embed"' not in text:
        out["status"] = "unavailable" if "may be broken" in text else "fetch_failed"
        return out
    m = re.search(r'video_url\\":\\"([^"]*?)\\"', text)
    if m:
        out["video_url"] = _decode_js_json(m.group(1))
        e = re.search(r"[?&]oe=([0-9A-Fa-f]+)", out["video_url"])
        out["expires"] = int(e.group(1), 16) if e else None
    m = re.search(r'<img class="EmbeddedMediaImage"[^>]*?src="([^"]+)"', text)
    out["thumb_url"] = htmllib.unescape(m.group(1)) if m else None
    media = re.search(r'data-media-type="(\w+)"', text)
    if out["video_url"]:
        out["status"] = "playable"
    elif "WatchOnInstagram" in text:
        out["status"] = "watch_on_instagram"
    elif media and media.group(1) in ("GraphImage", "GraphSidecar"):
        out["status"] = "image"
    return out


def fetch(code, tries=2):
    last = {"status": "fetch_failed", "video_url": None, "expires": None, "thumb_url": None}
    for attempt in range(tries):
        try:
            req = urllib.request.Request(f"https://www.instagram.com/reel/{code}/embed/", headers=HEADERS)
            with urllib.request.urlopen(req, timeout=30) as r:
                last = parse(r.read().decode("utf-8", "replace"))
            if last["status"] != "fetch_failed":
                return last
        except (urllib.error.URLError, OSError, ValueError):
            pass
        time.sleep(1.5 * (attempt + 1))
    return last
