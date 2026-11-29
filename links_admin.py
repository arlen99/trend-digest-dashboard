#!/usr/bin/env python3
"""
Two chores for saved Inspiration Links. Prints counts only: saved links are
private and this repo's CI logs are public.

  python3 links_admin.py add        Save the addresses in $LINKS_TO_ADD (one per
                                    line) through the dashboard API, skipping
                                    posts already saved. Env: EDIT_SECRET.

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
import sys
import time
import urllib.error
import urllib.request

import storage
from fetch_videos import video_pathname

DASHBOARD = "https://trend-digest-dashboard.vercel.app"
OLD_API = "https://blob.vercel-storage.com"
DONE_KEY = "_migration/old-links-copied.json"


def post_key(url):
    """Same post -> same key, however the address was spelled. Audio pages have
    no post id, so they compare by address without the tracking tail."""
    if "/audio/" in url or "/music/" in url:
        return url.split("?")[0].rstrip("/")
    return video_pathname(url) or url.split("?")[0].rstrip("/")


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
    if mode not in ("add", "copy-old"):
        raise SystemExit(__doc__)
    try:
        add() if mode == "add" else copy_old()
    except Exception as e:  # noqa: BLE001 — type and status only: messages can quote private data
        print(f"failed: {type(e).__name__} {getattr(e, 'code', '')}")
        sys.exit(1)
