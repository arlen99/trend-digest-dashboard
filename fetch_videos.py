#!/usr/bin/env python3
"""
Self-host the displayed posts' videos on Cloudflare R2 so they play INLINE natively
and never expire (IG/TikTok signed CDN URLs die in hours).

Per displayed video post: fetch a FRESH source URL (IG via fetch_post_by_url, TikTok
via fetch_one_video — the web endpoint strips it), download the MP4, upload to R2 at
a STABLE pathname (videos/<platform>_<shortcode>.mp4 → stable public URL), and point
the card's `video` field at its public URL.

Instagram streams (2026-12): most Instagram reels are not stored at all. Their
public embed page (ig_embed.py) gives a direct video link that plays from
Instagram's own servers; the link lasts ~32-36h and api/refresh-video.js fetches a
fresh one when it expires. A copy is still downloaded for: TikTok, bookmarked
(★ saved) posts, saved Inspiration Links, posts with a rotation fix, and posts
Instagram plays only on its own site ("Watch on Instagram") or not at all. Older
weeks move over STREAM_BACKFILL posts per run.

Retention (see plan_prune): before uploading, every run deletes any stored video
that nothing below still uses —
  - a post on one of the last KEEP_WEEKS boards (this week + the 25 before it),
    unless dismissed more than DISMISS_GRACE_DAYS ago, or it now streams
  - an example reel on THIS week's Trend Radar / Audio chart cards
  - a bookmarked (★ saved) post or a saved Inspiration Link (kept regardless)
If the bookmarks or saved links can't be read, NOTHING is deleted.

Pure stdlib (urllib) — runs in CI with no extra deps.
Usage: set -a && . ./.env && set +a && python3 fetch_videos.py
Env: TIKHUB_TOKEN, plus the R2_* settings listed in storage.py.
"""
import hashlib
import json
import os
import re
import subprocess
import tempfile
import time
import urllib.parse
import urllib.request
from pathlib import Path

import ig_embed
import storage

ROOT = Path(__file__).parent
DASH = ROOT / "dashboard"
TIKHUB = os.environ.get("TIKHUB_TOKEN")
STATE_KEY = "state/dashboard-state.json"
UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 "
      "(KHTML, like Gecko) Version/16 Safari/605.1.15")

# ffmpeg transpose filter values for a CLOCKWISE correction of N degrees (some
# source videos have their content baked in sideways — not a container rotation
# flag ffmpeg/browsers would auto-correct on their own, the actual pixels are
# rotated — curate_posts.py's Claude vision pass judges this from the thumbnail
# it already reviewed and sets post["rotate"] to the clockwise degrees needed).
_ROTATE_FILTER = {90: "transpose=1", 180: "transpose=1,transpose=1", 270: "transpose=2"}

KEEP_WEEKS = 26          # weekly boards (this one included) that keep their downloads
DISMISS_GRACE_DAYS = 7
STREAM_BACKFILL = int(os.environ.get("STREAM_BACKFILL", "100"))   # archived posts moved to streams per run
BOOKMARK_COPIES = 20      # bookmarked posts downloaded per run, at most


def rotate_mp4(mp4_bytes, degrees):
    vf = _ROTATE_FILTER.get(degrees)
    if not vf:
        return mp4_bytes
    with tempfile.TemporaryDirectory() as td:
        src, dst = f"{td}/in.mp4", f"{td}/out.mp4"
        Path(src).write_bytes(mp4_bytes)
        r = subprocess.run(["ffmpeg", "-y", "-i", src, "-vf", vf, "-c:a", "copy", dst],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
        if r.returncode != 0 or not Path(dst).exists():
            return mp4_bytes  # best-effort — ship the unrotated video rather than fail the post
        return Path(dst).read_bytes()


def ig_code(u):
    m = re.search(r"/(?:reel|reels|p|tv)/([A-Za-z0-9_-]+)", u or "");  return m.group(1) if m else ""


def tt_id(u):
    m = re.search(r"/video/(\d+)", u or "");  return m.group(1) if m else ""


def video_pathname(post_url):
    """The stored file a post's video lives at — /p/X and /reel/X share one."""
    plat = "tiktok" if "tiktok.com" in (post_url or "") else "instagram"
    code = tt_id(post_url) if plat == "tiktok" else ig_code(post_url)
    return f"videos/{plat}_{code}.mp4" if code else ""


th_calls = 0


def th(path):
    global th_calls
    for _ in range(4):
        try:
            req = urllib.request.Request("https://api.tikhub.io" + path,
                                         headers={"Authorization": "Bearer " + TIKHUB, "User-Agent": UA, "accept": "application/json"})
            th_calls += 1
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read().decode())
        except Exception:  # noqa: BLE001
            time.sleep(1.5)
    return {}


def deep_play_url(o):
    if isinstance(o, dict):
        pa = o.get("play_addr") or o.get("download_addr")
        if isinstance(pa, dict) and pa.get("url_list"):
            return pa["url_list"][0]
        for v in o.values():
            r = deep_play_url(v)
            if r:
                return r
    elif isinstance(o, list):
        for v in o:
            r = deep_play_url(v)
            if r:
                return r
    return ""


def fresh_source(p):
    """Fresh, downloadable MP4 URL for a post (IG or TikTok)."""
    if p.get("platform") == "tiktok":
        aid = tt_id(p["url"])
        return deep_play_url(th(f"/api/v1/tiktok/app/v3/fetch_one_video?aweme_id={aid}")) if aid else ""
    d = th(f"/api/v1/instagram/v1/fetch_post_by_url?post_url={urllib.parse.quote(p['url'])}")
    return (d.get("data", {}) or {}).get("video_url", "")


def download(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Referer": "https://www.tiktok.com/"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return r.read()


def video_list():
    return storage.listing(storage.MEDIA, "videos/")


def hosted(video):
    """Already on our R2 (old Vercel Blob URLs don't count — those get re-hosted)."""
    return bool(storage.media_key(video))


def _load_state():
    """The dashboard's synced state (dismissed/removedVideos/saved/…), or None if
    it can't be read or doesn't exist yet — "unknown" must never look like
    "nothing is saved", or the prune would delete bookmarked videos."""
    for attempt in range(3):
        try:
            raw = storage.get(storage.PRIVATE, STATE_KEY)
            return None if raw is None else json.loads(raw)
        except Exception:  # noqa: BLE001
            if attempt < 2:
                time.sleep(3)
    return None


def load_links():
    """(saved Inspiration Link rows, complete?) — complete is False if the list
    or any single row couldn't be read."""
    rows, complete = [], True
    try:
        listed = storage.listing(storage.PRIVATE, "links/")
    except Exception:  # noqa: BLE001
        return rows, False
    for obj in listed:
        try:
            rows.append(json.loads(storage.get(storage.PRIVATE, obj["key"])))
        except Exception:  # noqa: BLE001
            complete = False
    return rows, complete


def save_link_row(link):
    storage.put(storage.PRIVATE, f"links/{hashlib.md5(link['url'].encode()).hexdigest()}.json",
                json.dumps(link, ensure_ascii=False).encode(), "application/json")


def removed_set(state):
    """URLs to never (re-)download a video for: explicit removals (removedVideos —
    also covers the "Remove download" button on a post that's NOT dismissed, a
    separate valid action) UNION every currently-dismissed post (dismissed — dismissing
    is supposed to free its download too, per dismissWithConfirm, so honour that
    directly here rather than depending solely on removedVideos staying in sync).
    dismissed is the older, far more heavily-used field — relying on it too makes this
    robust even if removedVideos itself is incomplete (e.g. an active browser tab's
    stale in-memory copy overwriting a fresher server value between visits — a real,
    observed race in this single-user last-write-wins sync design)."""
    return set(state.get("removedVideos") or []) | set(state.get("dismissed") or [])


class EmbedCheck:
    """Instagram embed-page lookups for one run. After 5 failed fetches in a row it
    stops asking (Instagram blocking or changed) and posts are downloaded as before."""

    def __init__(self):
        self.calls = self.fails = 0

    def __call__(self, url):
        code = ig_code(url)
        if not code or self.fails >= 5:
            return None
        if self.calls:
            time.sleep(1.0)
        info = ig_embed.fetch(code)
        self.calls += 1
        self.fails = self.fails + 1 if info["status"] == "fetch_failed" else 0
        return info


def plan_prune(data, state, links, blobs):
    """Which stored videos to delete (pure — no network). Works on file names,
    not post URLs, so a file shared by two places survives if either needs it."""
    if not data.get("posts"):
        return []  # malformed/empty board — don't read that as "keep nothing"
    weeks = data.get("weeks") or {}
    boards = [data["posts"]] + [weeks[w].get("posts") or [] for w in sorted(weeks, reverse=True)[:KEEP_WEEKS - 1]]
    vmap = data.get("videos") or {}
    recent = [(p.get("url", ""), p.get("video")) for board in boards for p in board]
    recent += [(u, vmap.get(u)) for t in data.get("trends") or [] for u in t.get("examples") or []]
    recent += [(u, vmap.get(u)) for s in data.get("soundChart") or [] for u in s.get("samples") or []]

    dismissed_at = state.get("dismissedAt") or {}
    cutoff_ms = (time.time() - DISMISS_GRACE_DAYS * 86400) * 1000
    expired = set(state.get("removedVideos") or []) | {
        u for u in state.get("dismissed") or [] if dismissed_at.get(u) and dismissed_at[u] < cutoff_ms}

    # a post that plays from Instagram's own link needs no file (unless saved, below)
    keep = {video_pathname(u) for u, video in recent if not ig_embed.is_stream(video)} - {video_pathname(u) for u in expired}
    saved = [(url, row or {}) for url, row in (state.get("saved") or {}).items()]
    saved += [(row.get("url", ""), row) for row in links]
    for url, row in saved:
        keep |= {video_pathname(url), storage.any_media_key(row.get("video"))}
    return [b for b in blobs if b["key"].startswith("videos/") and b["key"] not in keep]


def scrub_missing(data, blobs):
    """Clear every `video` field (current, archived, example map) that points at
    an R2 file no longer stored, so the card falls back to the platform embed.
    Old Vercel Blob URLs are left alone: they're needed to copy those files over."""
    stored = {b["key"] for b in blobs}
    gone = lambda v: storage.media_key(v) and storage.media_key(v) not in stored
    posts = list(data.get("posts") or [])
    for wk in (data.get("weeks") or {}).values():
        posts += wk.get("posts") or []
    n = 0
    for p in posts:
        if gone(p.get("video")):
            p["video"] = ""; n += 1
    video_map = data.get("videos") or {}
    for url in [u for u, v in video_map.items() if gone(v)]:
        del video_map[url]; n += 1
    return n


def prune(data, state, links, links_complete):
    """Apply retention. Runs before the uploads so they have room. Returns the
    number of files deleted, or None if skipped."""
    try:
        blobs = video_list()
        deleted = None
        if state is None or not links_complete:
            print("Cleanup SKIPPED: bookmarks/saved links couldn't be read — nothing deleted.")
        else:
            doomed = plan_prune(data, state, links, blobs)
            storage.delete(storage.MEDIA, [b["key"] for b in doomed])
            names = {b["key"] for b in doomed}
            blobs = [b for b in blobs if b["key"] not in names]
            deleted = len(doomed)
            print(f"Cleanup: deleted {deleted} video(s), {sum(b.get('size') or 0 for b in doomed) // 2**20}MB.")
        if blobs:  # an empty listing is more likely a bad read than an empty store
            n = scrub_missing(data, blobs)
            if n:
                print(f"  cleared {n} link(s) to videos that are no longer stored.")
        return deleted
    except Exception as e:  # noqa: BLE001
        print(f"  cleanup failed (non-critical): {str(e)[:80]}")
        return None


def main():
    if not TIKHUB or storage.missing():
        raise SystemExit("Missing settings: " + ", ".join((["TIKHUB_TOKEN"] if not TIKHUB else []) + storage.missing()))
    data = json.loads((DASH / "data.json").read_text())
    state = _load_state()
    links, links_complete = load_links()
    pruned = prune(data, state, links, links_complete)
    removed = removed_set(state or {})
    if removed:
        print(f"Skipping {len(removed)} URLs the user removed (won't be re-downloaded).")
        # A dismiss+remove only clears the CURRENT week's copy of a post at the moment
        # it happens (client-side) — a post that's since rolled into an archived
        # weeks[] snapshot keeps its old, un-cleared video field forever, since nothing
        # else ever revisits frozen archives. Self-heal it here on every run: any post
        # anywhere in the archive whose URL is in `removed` gets its blob URL stripped,
        # so an old week can't keep serving a link to a video the user explicitly removed.
        archived_scrubbed = 0
        for wk_posts in (data.get("weeks") or {}).values():
            for p in (wk_posts.get("posts") or []):
                if p.get("url") in removed and storage.any_media_key(p.get("video")):
                    p["video"] = ""; archived_scrubbed += 1
        if archived_scrubbed:
            print(f"  scrubbed {archived_scrubbed} stale video links from archived weeks.")
    # displayed posts that are single videos (skip carousels/photos)
    vids = [p for p in data["posts"] if p.get("platform") == "tiktok"
            or (p.get("format") == "Reel" and not p.get("carousel"))]
    saved_urls = set(((state or {}).get("saved") or {}).keys())
    embed = EmbedCheck()
    streamable = lambda p: p.get("platform", "instagram") == "instagram" and p["url"] not in saved_urls and not p.get("rotate")
    ok, fail, kept, streamed = 0, 0, 0, 0
    for p in vids:
        plat = p.get("platform", "instagram")
        code = tt_id(p["url"]) if plat == "tiktok" else ig_code(p["url"])
        if not code:
            continue
        if p["url"] in removed:
            # user removed this download via the dashboard — honour that, drop any stale URL
            if storage.any_media_key(p.get("video")):
                p["video"] = ""
            continue
        if streamable(p):
            info = embed(p["url"])
            if info:
                p["igEmbed"] = info["status"]
            if info and info["video_url"]:
                p["video"] = info["video_url"]      # plays from Instagram; any old copy is cleaned up next run
                streamed += 1
                continue
        # already self-hosted? keep it — these URLs never expire, so no re-fetch
        if hosted(p.get("video")):
            kept += 1
            continue
        pathname = f"videos/{plat}_{code}.mp4"
        try:
            src = fresh_source(p)
            if not src:
                fail += 1; continue
            mp4 = download(src)
            if len(mp4) < 5000:
                fail += 1; continue
            if p.get("rotate"):
                mp4 = rotate_mp4(mp4, p["rotate"])
            p["video"] = storage.put(storage.MEDIA, pathname, mp4, "video/mp4")
            ok += 1
            print(f"  ✓ {plat:9} @{p['account'][:16]:<16} {len(mp4)//1024:>5}KB")
        except Exception as e:  # noqa: BLE001
            fail += 1
            print(f"  ✗ {plat} @{p.get('account')}: {str(e)[:50]}")
        time.sleep(0.2)

    # ---- ALSO self-host example/sample reels referenced by Trend Radar cards + Audio chart,
    # so the in-app popup plays natively instead of falling back to the platform embed.
    ex_urls = set()
    for t in data.get("trends", []):
        for u in (t.get("examples") or []):
            ex_urls.add(u)
    for s in data.get("soundChart", []):
        for u in (s.get("samples") or []):
            ex_urls.add(u)
    video_map = data.get("videos", {}) or {}
    # any URL already in the post pool? reuse its stored video — no re-fetch
    by_url = {p["url"]: p["video"] for p in data["posts"] if hosted(p.get("video"))}
    ex_ok = ex_kept = ex_fail = 0
    ex_streamed = 0
    for url in ex_urls:
        if url in removed:
            # user removed this download via the dashboard — honour the choice; strip any stale mapping
            video_map.pop(url, None)
            continue
        if "instagram.com" in url and url not in saved_urls:
            info = embed(url)
            if info and info["video_url"]:
                video_map[url] = info["video_url"]
                ex_streamed += 1
                continue
        if hosted(video_map.get(url)):
            ex_kept += 1; continue
        if url in by_url:
            video_map[url] = by_url[url]; ex_kept += 1; continue
        plat = "tiktok" if "tiktok.com" in url else "instagram"
        code = tt_id(url) if plat == "tiktok" else ig_code(url)
        if not code:
            continue
        pathname = f"videos/{plat}_{code}.mp4"
        try:
            src = fresh_source({"platform": plat, "url": url})
            if not src:
                ex_fail += 1; continue
            mp4 = download(src)
            if len(mp4) < 5000:
                ex_fail += 1; continue
            video_map[url] = storage.put(storage.MEDIA, pathname, mp4, "video/mp4"); ex_ok += 1
            print(f"  ✓ EX {plat:9} {url.split('/')[-2][:14]:<14} {len(mp4)//1024:>5}KB")
        except Exception as e:  # noqa: BLE001
            ex_fail += 1
            print(f"  ✗ EX {plat} {url[-18:]}: {str(e)[:50]}")
        time.sleep(0.2)

    data["videos"] = video_map

    # ---- bookmarked (★ saved) posts always keep a copy. The page plays it via
    # data["videos"][url], which it prefers over the post's own (stream) link.
    bk_new = bk_have = 0
    try:
        stored = {b["key"] for b in video_list()}
    except Exception:  # noqa: BLE001
        stored = None
    for url, row in ((state or {}).get("saved") or {}).items():
        row = row or {}
        is_video = "tiktok.com" in url or (row.get("format") == "Reel" and not row.get("carousel"))
        pathname = video_pathname(url)
        if stored is None or not is_video or not pathname or url in removed:
            continue
        if pathname in stored:
            video_map[url] = storage.public_url(pathname); bk_have += 1
            continue
        if bk_new >= BOOKMARK_COPIES:
            continue
        try:
            plat = "tiktok" if "tiktok.com" in url else "instagram"
            src = fresh_source({"platform": plat, "url": url})
            mp4 = download(src) if src else b""
            if len(mp4) >= 5000:
                video_map[url] = storage.put(storage.MEDIA, pathname, mp4, "video/mp4"); bk_new += 1
        except Exception as e:  # noqa: BLE001
            print(f"  ✗ bookmark copy {plat}: {type(e).__name__}")
        time.sleep(0.2)

    # ---- older weeks: move stored Instagram reels to streams, a batch per run
    seen, backfilled = set(), 0
    weeks = data.get("weeks") or {}
    for w in sorted(weeks, reverse=True)[:KEEP_WEEKS - 1]:
        for p in weeks[w].get("posts") or []:
            url = p.get("url", "")
            if (len(seen) >= STREAM_BACKFILL or url in seen or url in removed or p.get("format") != "Reel"
                    or p.get("carousel") or not streamable(p) or ig_embed.is_stream(p.get("video"))
                    or p.get("igEmbed") in ("watch_on_instagram", "unavailable", "image")):
                continue
            seen.add(url)
            info = embed(url)
            if not info:
                continue
            for wk in weeks.values():                # same post can sit in several weeks
                for q in wk.get("posts") or []:
                    if q.get("url") == url:
                        q["igEmbed"] = info["status"]
                        if info["video_url"]:
                            q["video"] = info["video_url"]
            backfilled += bool(info["video_url"])

    # ---- ALSO self-host Inspiration Links (dashboard/api/save-link.js) — that feature
    # never self-hosted anything itself, so every saved link's `video` field
    # is whatever raw, SIGNED, hours-lived CDN URL TikHub returned at save time. Once
    # that expires the card silently falls back to the platform embed (or, if the post
    # itself is gone, the platform's own "broken link" state) — same failure mode board
    # posts had before this script existed. Reuses the SAME stable pathname scheme as
    # board posts (videos/<platform>_<code>.mp4), so a reel that's both a board post and
    # a saved link shares one stored file — no duplicate storage, one fetch either way.
    li_ok = li_kept = li_fail = 0
    for link in links:
        url = link.get("url", "")
        if link.get("type") not in ("reel", "video", "post"):  # audio pages, TikTok sounds, profiles — no single video
            continue
        if url in removed:  # user explicitly removed this download — honour it, don't re-fetch
            if storage.any_media_key(link.get("video")):
                link["video"] = ""
                try:
                    save_link_row(link)
                except Exception:  # noqa: BLE001
                    pass
            continue
        if hosted(link.get("video")):
            li_kept += 1; continue
        plat = "tiktok" if link.get("platform") == "tt" else "instagram"
        code = tt_id(url) if plat == "tiktok" else ig_code(url)
        if not code:
            continue
        pathname = f"videos/{plat}_{code}.mp4"
        try:
            blob_url = next((v for v in (by_url.get(url), video_map.get(url)) if hosted(v)), "")  # board post or example reel? reuse it
            if not blob_url:
                src = fresh_source({"platform": plat, "url": url})
                if not src:
                    li_fail += 1; continue
                mp4 = download(src)
                if len(mp4) < 5000:
                    li_fail += 1; continue
                blob_url = storage.put(storage.MEDIA, pathname, mp4, "video/mp4")
            link["video"] = blob_url
            save_link_row(link)
            li_ok += 1
        except Exception as e:  # noqa: BLE001
            li_fail += 1
            # no address or account here: saved links are private, this log is committed publicly
            print(f"  ✗ LINK {plat}: {type(e).__name__}")
        time.sleep(0.2)

    # This count is cosmetic for the summary line below — unlike every write above,
    # it was never wrapped, so a transient Blob failure here would crash the whole
    # pipeline after everything else already succeeded. Not worth that risk.
    try:
        total = len(video_list())
    except Exception as e:  # noqa: BLE001
        total = -1
        print(f"  video count failed (cosmetic only): {str(e)[:80]}")
    (DASH / "data.json").write_text(json.dumps(data, ensure_ascii=False, indent=2))
    print(f"\nBoard posts: {ok} new, {kept} kept, {fail} failed, {streamed} streamed from Instagram"
          f" ({embed.calls} embed checks{', stopped after repeated failures' if embed.fails >= 5 else ''})."
          f"\nExample reels: {ex_ok} new, {ex_kept} kept, {ex_fail} failed, {ex_streamed} streamed from Instagram."
          f"\nBookmarks: {bk_new} new copies, {bk_have} already stored."
          f"\nOlder weeks: {backfilled} of {len(seen)} checked moved to streams."
          f"\nInspiration links: {li_ok} new, {li_kept} kept, {li_fail} failed."
          f"\nCleanup: {'skipped' if pruned is None else f'{pruned} video(s) deleted'} (keeps {KEEP_WEEKS} weeks + saved)."
          f"\nStorage now holds {total if total >= 0 else 'an unknown number of'} videos.")
    import cost_tracker
    cost_tracker.record("fetch_videos", tikhub_calls=th_calls)


if __name__ == "__main__":
    main()
