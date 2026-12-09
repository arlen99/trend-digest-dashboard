#!/usr/bin/env python3
"""
Two chores for saved Inspiration Links. Prints counts only: saved links are
private and this repo's CI logs are public.

  python3 links_admin.py add        Save the addresses in $LINKS_TO_ADD (one per
                                    line) through the dashboard API, skipping
                                    posts already saved. Env: EDIT_SECRET.

  python3 links_admin.py tidy [--go]
                                    One address per post: rewrite each saved link
                                    to its address without tracking tails, and
                                    merge copies of the same post into the oldest
                                    one (newer copies only fill its empty fields).
                                    Dry run unless --go. Env: the R2_* settings.

  python3 links_admin.py copy-old   Copy the links left in the old Vercel Blob
                                    store to R2, once that store unblocks. A post
                                    saved again in the meantime is merged (old
                                    note, save date and on-screen text kept), not
                                    duplicated. Does nothing while blocked, and
                                    nothing again once done.
                                    Env: BLOB_READ_WRITE_TOKEN + the R2_* settings.
"""
import hashlib
import json
import os
import re
import sys
from collections import defaultdict
import time
import urllib.error
import urllib.request

import storage
from fetch_videos import video_pathname

DASHBOARD = "https://trend-digest-dashboard.vercel.app"
OLD_API = "https://blob.vercel-storage.com"
DONE_KEY = "_migration/old-links-copied.json"


def canonical_url(raw):
    """Address without tracking tails or spelling variants. Keep in step with
    canonicalUrl() in dashboard/api/save-link.js."""
    m = re.match(r"https?://(?:www\.)?(instagram\.com|tiktok\.com)(/[^?#]*)", raw or "", re.I)
    if m:
        host, path = m.group(1).lower(), re.sub(r"/{2,}", "/", m.group(2))
        if host == "instagram.com":
            if a := re.match(r"/reels?/audio/(\d+)", path):
                return f"https://www.instagram.com/reels/audio/{a.group(1)}/"
            if a := re.match(r"/(reel|reels|p|tv)/([A-Za-z0-9_-]+)", path):
                return f"https://www.instagram.com/{'reel' if a.group(1) == 'reels' else a.group(1)}/{a.group(2)}/"
        if a := re.match(r"/(@[^/]+)/video/(\d+)", path):
            return f"https://www.tiktok.com/{a.group(1)}/video/{a.group(2)}"
        if a := re.match(r"/music/([^/]+)", path):
            return f"https://www.tiktok.com/music/{a.group(1)}"
    return raw


def link_key(url):
    return f"links/{hashlib.md5(url.encode()).hexdigest()}.json"


def post_key(url):
    """Same post -> same key, however the address was spelled. Audio pages have
    no post id, so they compare by clean address; other sites keep their full
    address (a YouTube watch?v= link IS its query)."""
    c = canonical_url(url)
    if "/audio/" in c or "/music/" in c:
        return c
    return video_pathname(c) or c


def merge(old, new):
    """A link saved again on R2, plus what only the old record knows."""
    out = dict(new)
    for field in ("note", "videoText", "source"):
        if old.get(field) and not out.get(field):
            out[field] = old[field]
    dates = [d for d in (old.get("savedAt"), new.get("savedAt")) if d]
    if dates:
        out["savedAt"] = min(dates)
    if storage.media_key(old.get("video")) and not storage.media_key(out.get("video")):
        out["video"] = old["video"]
    return out


# ---------------- add ----------------
def api(body=None):
    req = urllib.request.Request(
        f"{DASHBOARD}/api/save-link", method="POST" if body else "GET",
        data=json.dumps(body).encode() if body else None,
        headers={"X-Edit-Secret": os.environ["EDIT_SECRET"], "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=90) as r:
        return json.loads(r.read())


def add():
    wanted = [u.strip() for u in os.environ.get("LINKS_TO_ADD", "").split() if u.strip()]
    current = api()
    if current.get("blocked"):
        raise SystemExit("storage refused the read; nothing saved")
    have = {post_key(l["url"]) for l in current.get("links", [])}
    added = skipped = detailed = 0
    for url in wanted:
        if post_key(url) in have:
            skipped += 1
            continue
        result = api({"url": url})
        added += 1
        detailed += bool(result.get("enriched"))
        have.add(post_key(url))
    print(f"asked to save {len(wanted)}: {added} added ({detailed} with post details), {skipped} already saved")
    print(f"saved links now: {len(api().get('links', []))}")


# ---------------- tidy ----------------
def tidy(go):
    rows = [(o["key"], json.loads(storage.get(storage.PRIVATE, o["key"]))) for o in storage.listing(storage.PRIVATE, "links/")]
    groups = defaultdict(list)
    for key, row in rows:
        groups[post_key(row.get("url", ""))].append((key, row))
    writes, deletes, merged = [], [], 0
    for members in groups.values():
        members.sort(key=lambda kr: kr[1].get("savedAt") or "9999")       # oldest first
        base = dict(members[0][1])
        for _, other in sorted(members[1:], key=lambda kr: kr[1].get("savedAt") or "", reverse=True):
            for field, value in other.items():                            # newer copies fill gaps only
                if value not in (None, "", [], {}) and base.get(field) in (None, "", [], {}):
                    base[field] = value
        merged += len(members) - 1
        base["url"] = canonical_url(base.get("url", ""))
        target = link_key(base["url"])
        if len(members) > 1 or members[0][0] != target or members[0][1] != base:
            writes.append((target, base))
            deletes += [k for k, _ in members if k != target]
    print(f"saved links: {len(rows)} | posts: {len(groups)} | copies to merge away: {merged} | records to rewrite: {len(writes)}")
    if not go:
        print("dry run — nothing changed")
        return
    for target, row in writes:                                            # write first, then delete
        storage.put(storage.PRIVATE, target, json.dumps(row, ensure_ascii=False).encode(), "application/json")
    storage.delete(storage.PRIVATE, deletes)
    print(f"done: {len(writes)} written, {len(deletes)} deleted; saved links now {len(storage.listing(storage.PRIVATE, 'links/'))}")


# ---------------- copy-old ----------------
def old_list(prefix):
    req = urllib.request.Request(f"{OLD_API}?prefix={prefix}",
                                 headers={"authorization": "Bearer " + os.environ["BLOB_READ_WRITE_TOKEN"]})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read())["blobs"]


def old_read(url):
    with urllib.request.urlopen(f"{url}?t={int(time.time())}", timeout=120) as r:
        return r.read()


def finish(done):
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as f:
            f.write(f"done={'true' if done else 'false'}\n")


def copy_old():
    if storage.get(storage.PRIVATE, DONE_KEY) is not None:
        print("already copied")
        return finish(True)
    listed = old_list("links/")
    try:
        rows = [json.loads(old_read(o["url"])) for o in listed]
    except urllib.error.HTTPError as e:
        if e.code != 403:
            raise
        print(f"old store still blocked; {len(listed)} links waiting")
        return finish(False)

    existing = {}
    for obj in storage.listing(storage.PRIVATE, "links/"):
        row = json.loads(storage.get(storage.PRIVATE, obj["key"]))
        existing[post_key(row["url"])] = (obj["key"], row)

    added = merged = videos = 0
    for old in rows:
        # the stored video, if this link had one (the post may since be gone)
        path = storage.any_media_key(old.get("video"))
        if path and not storage.media_key(old.get("video")):
            try:
                old["video"] = storage.put(storage.MEDIA, path, old_read(old["video"]), "video/mp4")
                videos += 1
            except urllib.error.HTTPError as e:
                if e.code != 404:
                    raise
                old["video"] = ""
        key = post_key(old["url"])
        if key in existing:
            target, row = existing[key][0], merge(old, existing[key][1])
            merged += 1
        else:
            target, row = f"links/{hashlib.md5(old['url'].encode()).hexdigest()}.json", old
            added += 1
        storage.put(storage.PRIVATE, target, json.dumps(row, ensure_ascii=False).encode(), "application/json")
        existing[key] = (target, row)

    storage.put(storage.PRIVATE, DONE_KEY, json.dumps({"links": len(rows)}).encode(), "application/json")
    print(f"copied {len(rows)} old links: {added} added, {merged} merged with ones saved since; {videos} videos copied")
    finish(True)


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    if mode not in ("add", "copy-old", "tidy"):
        raise SystemExit(__doc__)
    try:
        if mode == "add":
            add()
        elif mode == "tidy":
            tidy("--go" in sys.argv)
        else:
            copy_old()
    except Exception as e:  # noqa: BLE001 — type and status only: messages can quote private data
        print(f"failed: {type(e).__name__} {getattr(e, 'code', '')}")
        sys.exit(1)
