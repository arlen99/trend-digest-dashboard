#!/usr/bin/env python3
"""
Apply queued account add/removes from the dashboard's synced state to the local
reference pools BEFORE the weekly scrape runs.

Source: `accountEdits` field on the synced state (state/dashboard-state.json),
written by the dashboard's Accounts panel. Shape:
  { igAdd:[handle,...], igRemove:[handle,...], ttAdd:[handle,...], ttRemove:[handle,...] }

Applies them to accounts.json + tiktok_accounts.json (handles are case-insensitive,
de-duped; preserves the existing JSON structure), then CLEARS the queue on the backend
so the same edits aren't reapplied next week.

Snowballing (discover.py + bootstrap.py) reads accounts.json directly, so any added
accounts immediately become snowball seeds on the next run — no extra wiring.

Usage: set -a && . ./.env && set +a && python3 apply_account_edits.py
Env: the R2_* settings listed in storage.py. Optional STATE_BLOB_PATH (default state/dashboard-state.json).
Safe no-op if R2 isn't configured or no edits are queued.
"""
import json
import os
import urllib.request
from datetime import datetime
from pathlib import Path

import storage

ROOT = Path(__file__).parent
PATH = os.environ.get("STATE_BLOB_PATH", "state/dashboard-state.json")


def read_state():
    """Parsed state JSON, {} if none exists yet, or None if it can't be read."""
    if not storage.configured():
        return None
    try:
        raw = storage.get(storage.PRIVATE, PATH)
        return {} if raw is None else json.loads(raw)
    except Exception as e:  # noqa: BLE001
        print(f"  state read failed: {str(e)[:80]}")
        return None


def pending_adds():
    """Profile URLs shared via /api/save-link are queued as their own objects at
    account-adds/<platform>_<handle>.json (they can't be merged into the shared
    state server-side without risking a lost write). Returns
    ({'ig': [handles], 'tt': [handles]}, [keys to delete after applying])."""
    adds, keys = {"ig": [], "tt": []}, []
    if not storage.configured():
        return adds, keys
    try:
        for obj in storage.listing(storage.PRIVATE, "account-adds/"):
            try:
                j = json.loads(storage.get(storage.PRIVATE, obj["key"]))
                plat = "tt" if j.get("platform") == "tt" else "ig"
                if j.get("handle"):
                    adds[plat].append(j["handle"])
                keys.append(obj["key"])
            except Exception as e:  # noqa: BLE001 - skip one unreadable entry, keep the rest
                print(f"  pending-add unreadable ({obj['key']}): {str(e)[:60]}")
    except Exception as e:  # noqa: BLE001
        print(f"  pending-adds list failed: {str(e)[:80]}")
    return adds, keys


def apply_to(path: Path, add: list, remove: list) -> tuple[int, int]:
    if not path.exists():
        return 0, 0
    data = json.loads(path.read_text())
    pool = data.get("accounts", [])
    lower = {h.lower() for h in pool}
    removed = 0
    if remove:
        rem_lower = {h.lower().lstrip("@").strip() for h in remove if h}
        new_pool = [h for h in pool if h.lower() not in rem_lower]
        removed = len(pool) - len(new_pool)
        pool = new_pool; lower = {h.lower() for h in pool}
    added = 0
    for h in add or []:
        h = (h or "").lstrip("@").strip()
        if h and h.lower() not in lower:
            pool.append(h); lower.add(h.lower()); added += 1
    data["accounts"] = pool
    data[f"_dashboard_edit_{datetime.now().strftime('%Y-%m-%d')}"] = f"+{added} / -{removed} via Accounts panel"
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2))
    return added, removed


def main():
    state = read_state()
    edits = (state or {}).get("accountEdits") or {}
    ig_add, ig_rem = edits.get("igAdd") or [], edits.get("igRemove") or []
    tt_add, tt_rem = edits.get("ttAdd") or [], edits.get("ttRemove") or []
    pending, pending_keys = pending_adds()
    ig_add = ig_add + pending["ig"]
    tt_add = tt_add + pending["tt"]
    if pending_keys:
        print(f"  shared-profile queue: +{len(pending['ig'])} IG / +{len(pending['tt'])} TikTok")
    if not (ig_add or ig_rem or tt_add or tt_rem):
        print("No queued account edits."); return

    ia, ir = apply_to(ROOT / "accounts.json", ig_add, ig_rem)
    ta, tr = apply_to(ROOT / "tiktok_accounts.json", tt_add, tt_rem)
    print(f"Applied IG: +{ia} / -{ir}  |  TikTok: +{ta} / -{tr}")

    # consume the shared-profile entries now they're applied (apply_to already
    # dedupes, so a failed delete just means a harmless re-apply next run)
    if pending_keys:
        try:
            storage.delete(storage.PRIVATE, pending_keys); print(f"Consumed {len(pending_keys)} shared-profile entries.")
        except Exception as e:  # noqa: BLE001
            print(f"  could not delete shared-profile entries (will re-apply next run): {str(e)[:80]}")

    # clear the queue (keep the rest of the state — bookmarks, dismissals)
    if state is None:   # unreadable: writing now would replace bookmarks with an empty file
        return
    state["accountEdits"] = {"igAdd": [], "igRemove": [], "ttAdd": [], "ttRemove": []}
    try:
        storage.put(storage.PRIVATE, PATH, json.dumps(state).encode(), "application/json")
        print("Cleared account-edit queue on backend.")
    except Exception as e:  # noqa: BLE001
        print(f"  could not clear queue (will retry next run): {str(e)[:80]}")


if __name__ == "__main__":
    main()
