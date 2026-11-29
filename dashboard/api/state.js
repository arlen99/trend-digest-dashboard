// Single-user, passphrase-gated cross-device state for the Trend Digest dashboard.
// Stores one private JSON object on R2: { saved:{url:post}, dismissed:[url], accountEdits:{igAdd,igRemove,ttAdd,ttRemove} }.
// GET  -> returns the state (so every device hydrates the same bookmarks/dismissals/account edits).
// POST -> replaces the state with the request body (client holds the merged state, last-write-wins).
// Auth: X-Edit-Secret header (or ?secret=) must equal process.env.EDIT_SECRET.

const r2 = require("../lib/r2");

const PATH = "state/dashboard-state.json";

// Returns { state, blocked }. `blocked` means the store is refusing us (403 —
// bad key or a suspended account); "nothing saved yet" is a plain {}. Any other
// failure throws, so the client never mistakes an outage for an empty state and
// overwrites one with the other.
async function readState() {
  try {
    return { state: (await r2.getJson(r2.priv(), PATH)) || {}, blocked: false };
  } catch (e) {
    if (e.status === 403) return { state: {}, blocked: true };
    throw e;
  }
}

// Profile URLs shared via /api/save-link are queued as their own atomic blobs at
// account-adds/<platform>_<handle>.json (see save-link.js for why they can't be
// written into this state blob directly). Merge them into the accountEdits we
// return so the Accounts panel shows them as pending immediately; the weekly
// apply_account_edits.py run consumes and deletes the blobs. Display-side merge
// only — never written back here. Caveat: un-queuing a SHARED add in the panel
// won't stick (it re-merges on next load) until the weekly run consumes it.
async function mergePendingAdds(state) {
  try {
    const blobs = await r2.list(r2.priv(), "account-adds/");
    if (!blobs.length) return state;
    const ed = (state.accountEdits = state.accountEdits || {});
    ed.igAdd = ed.igAdd || []; ed.ttAdd = ed.ttAdd || [];
    await Promise.all(blobs.map(async (b) => {
      try {
        const j = await r2.getJson(r2.priv(), b.key);
        if (!j || !j.handle) return;
        const key = j.platform === "tt" ? "ttAdd" : "igAdd";
        const n = j.handle.toLowerCase();
        if (!ed[key].some((x) => x.toLowerCase() === n)) ed[key].push(n);
      } catch (e) { /* skip unreadable entries */ }
    }));
  } catch (e) { /* pending-adds merge is best-effort */ }
  return state;
}

module.exports = async (req, res) => {
  const secret = process.env.EDIT_SECRET;
  res.setHeader("Cache-Control", "no-store");
  if (!r2.configured() || !secret) {
    res.status(503).json({ error: "backend not configured (set EDIT_SECRET + the R2_* settings in Vercel)" });
    return;
  }
  const pass = req.headers["x-edit-secret"] || (req.query && req.query.secret);
  if (pass !== secret) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  try {
    if (req.method === "GET") {
      const { state, blocked } = await readState();
      const merged = await mergePendingAdds(state);
      res.status(200).json({ ...merged, blocked });
      return;
    }
    if (req.method === "POST") {
      const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
      try {
        await r2.putJson(r2.priv(), PATH, body);
      } catch (e) {
        res.status(507).json({ ok: false, error: String(e.message || e).slice(0, 160) });
        return;
      }
      res.status(200).json({ ok: true });
      return;
    }
    res.status(405).json({ error: "method not allowed" });
  } catch (e) {
    res.status(500).json({ error: String(e).slice(0, 120) });
  }
};
