#!/usr/bin/env python3
"""
Write / read / delete one small test object in each R2 bucket, through both
clients (storage.py and dashboard/lib/r2.js). Exits 1 if anything fails.

Prints only PASS/FAIL and S3 error codes — this repo's CI logs are public, and
raw S3 error bodies can echo the access key id.

Usage: python3 r2_check.py            Env: the R2_* settings listed in storage.py.
       python3 r2_check.py --live     Env: EDIT_SECRET (checks the deployed API).
"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

import storage

fails = 0


def check(name, ok):
    global fails
    fails += not ok
    print(("PASS " if ok else "FAIL ") + name)


def public_status(key):
    try:
        req = urllib.request.Request(storage.public_url(key), headers={"User-Agent": "trend-digest-check"})
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, b""


NODE = """
const r2 = require("./dashboard/lib/r2");
(async () => {
  const key = process.argv[1];
  for (const [label, bucket] of [["media", r2.media()], ["private", r2.priv()]]) {
    if ((await r2.getJson(bucket, key)) !== null) throw new Error(label + ": missing key not null");
    await r2.putJson(bucket, key, { ok: label });
    if ((await r2.getJson(bucket, key)).ok !== label) throw new Error(label + ": read back differs");
    if (!(await r2.list(bucket, key)).some((o) => o.key === key && o.size > 0)) throw new Error(label + ": not listed");
    await r2.del(bucket, key);
    if ((await r2.list(bucket, key)).length) throw new Error(label + ": still listed");
  }
})().catch((e) => { console.log((e.body || e.message).match(/<Code>[^<]+<\\/Code>/)?.[0] || e.status || e.message); process.exit(1); });
"""


def live():
    """Ask the deployed API what it sees — proves the R2 settings in Vercel work.
    Counts and dates only; never names, addresses or other saved content."""
    base = "https://trend-digest-dashboard.vercel.app"
    got = {}
    for name in ("state", "save-link"):
        req = urllib.request.Request(f"{base}/api/{name}", headers={"X-Edit-Secret": os.environ["EDIT_SECRET"]})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                got[name] = json.load(r)
        except urllib.error.HTTPError as e:
            check(f"live /api/{name}: HTTP {e.code}", False)
            continue
        check(f"live /api/{name}: reads storage (not refused)", not got[name].get("blocked"))
    st, links = got.get("state", {}), got.get("save-link", {}).get("links", [])
    adds = st.get("accountEdits") or {}
    print("browser has synced to this store:", bool(st.get("updatedAt")))
    print("bookmarks:", len(st.get("saved") or {}), "| dismissed:", len(st.get("dismissed") or []))
    print("accounts queued to add:", len(adds.get("igAdd") or []) + len(adds.get("ttAdd") or []))
    print("saved links:", len(links), "| saved on:", [l.get("savedAt", "")[:16] for l in links])
    print("FAILURES:", fails)
    sys.exit(1 if fails else 0)


def main():
    if "--live" in sys.argv:
        live()
    if storage.missing():
        raise SystemExit("Missing settings: " + ", ".join(storage.missing()))
    key = f"_healthcheck/{uuid.uuid4().hex}.txt"
    try:
        storage.put(storage.MEDIA, key, b"media-ok", "text/plain")
        status, body = public_status(key)
        for _ in range(5):
            if status == 200:
                break
            time.sleep(3)
            status, body = public_status(key)
        check("media: upload, then read through the public address", status == 200 and body == b"media-ok")
        check("media: listed", any(o["key"] == key and o["size"] == 8 for o in storage.listing(storage.MEDIA, "_healthcheck/")))
        storage.delete(storage.MEDIA, [key])
        check("media: deleted", not storage.listing(storage.MEDIA, key))

        check("private: a missing object reads as 'none'", storage.get(storage.PRIVATE, key) is None)
        storage.put(storage.PRIVATE, key, b"one", "text/plain")
        storage.put(storage.PRIVATE, key, b"two", "text/plain")
        check("private: overwrite is read back at once", storage.get(storage.PRIVATE, key) == b"two")
        check("private: not readable through the public address", public_status(key)[0] != 200)
        storage.delete(storage.PRIVATE, [key])
        check("private: deleted", storage.get(storage.PRIVATE, key) is None)
    except urllib.error.HTTPError as e:
        code = re.search(r"<Code>([^<]+)</Code>", getattr(e, "body", ""))
        check(f"python client: HTTP {e.code} {code.group(1) if code else ''}", False)

    node = subprocess.run(["node", "-e", NODE, key], capture_output=True, text=True, timeout=120,
                          cwd=Path(__file__).parent)
    check("node client (used by the dashboard API): write, read, list, delete" + (f" — {node.stdout.strip()[:80]}" if node.returncode else ""),
          node.returncode == 0)
    print("FAILURES:", fails)
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
