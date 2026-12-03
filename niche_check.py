#!/usr/bin/env python3
"""
Is a reel actually about travel / cinematic filmmaking? Claude reads each reel's
caption and account name and decides, for the niche audio chart (audio_trends.py).

Not hook_search.niche_signal(): that keyword test passed only 42 of the 88 reels
on the 2026-11-30 board and failed plain travel captions ("📍 St Moritz,
Switzerland", "the alps, dear to my heart"). These reels all come from the niche
watchlist, so the question is the reverse one — drop a reel only when its caption
shows it is about something else (a sale, a giveaway, a gym session, ...).

Verdicts are cached by reel code in output/niche_verdicts.json (committed): the
same reels come back week after week, so each one is judged once.

Env: ANTHROPIC_API_KEY. Without it, or if a call fails, the unjudged reels come
back as None and the caller decides what to do with them.
"""
import json
from pathlib import Path

ROOT = Path(__file__).parent
CACHE = ROOT / "output" / "niche_verdicts.json"
MODEL = "claude-opus-5-5"
BATCH = 40

SYSTEM = """You sort Instagram reels for a weekly digest about travel and cinematic filmmaking.
Every reel comes from a creator on that niche's watchlist. For each one you get the account
name and the caption (often short, sometimes empty). Judge what the reel itself SHOWS.

The niche covers: travel and destinations (places, landscapes, cities, weather and seasons
somewhere, road trips, nature, adventure, outdoor and water sports, underwater) and
filmmaking (cinematic shots, drone/FPV, camera gear used to film, editing, colour grading,
breakdowns, behind-the-scenes, a creator's own films).

A promo line does not change the topic: "Mt Fuji ... comment LUTS for my Black Friday deal"
is still a travel reel, and "colour grading breakdown ... link in bio" is still filmmaking.

Answer niche=false only when the reel itself is about something else: a product unboxing or
review of non-filming gear, an ad or giveaway with no travel or filmmaking content, a meme,
fitness, food, fashion, dating or personal-life post, news, or another unrelated topic.
If the caption is empty, vague or a single phrase, answer niche=true — the account is
already a niche creator."""

SCHEMA = {
    "type": "object",
    "properties": {
        "verdicts": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"id": {"type": "integer"}, "niche": {"type": "boolean"}},
                "required": ["id", "niche"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["verdicts"],
    "additionalProperties": False,
}

usage = {"calls": 0, "input_tokens": 0, "output_tokens": 0}


def _load():
    return json.loads(CACHE.read_text()) if CACHE.exists() else {}


def _ask(client, chunk):
    """{reel code: bool} for one batch. Raises on any failure."""
    lines = "\n".join(f"{i}. @{r['account']}: {json.dumps((r.get('caption') or '')[:300], ensure_ascii=False)}"
                      for i, r in enumerate(chunk))
    resp = client.beta.messages.create(
        model=MODEL,
        max_tokens=16000,
        betas=["server-side-fallback-2026-07-01"],
        fallbacks="default",
        system=SYSTEM,
        output_config={"effort": "low", "format": {"type": "json_schema", "schema": SCHEMA}},
        messages=[{"role": "user", "content": f"Judge each reel. Return one verdict per id.\n\n{lines}"}],
    )
    usage["calls"] += 1
    usage["input_tokens"] += resp.usage.input_tokens
    usage["output_tokens"] += resp.usage.output_tokens
    if resp.stop_reason != "end_turn":
        raise RuntimeError(f"stop_reason {resp.stop_reason}")
    got = {v["id"]: v["niche"] for v in json.loads(next(b.text for b in resp.content if b.type == "text"))["verdicts"]}
    if set(got) != set(range(len(chunk))):
        raise RuntimeError("verdict ids do not match the batch")
    return {r["code"]: got[i] for i, r in enumerate(chunk)}


def judge(reels):
    """reels: [{"code", "account", "caption"}] -> {code: True | False | None}.
    None = could not be judged (no key, API error, refusal)."""
    cache = _load()
    todo = list({r["code"]: r for r in reels if r["code"] not in cache}.values())
    if todo:
        try:
            import anthropic
            client = anthropic.Anthropic()
        except Exception as e:  # noqa: BLE001 — SDK missing or no credentials
            print(f"  niche check unavailable ({type(e).__name__}); {len(todo)} reels left unjudged")
            todo = []
        for i in range(0, len(todo), BATCH):
            try:
                cache.update(_ask(client, todo[i:i + BATCH]))
            except Exception as e:  # noqa: BLE001 — keep what is judged so far
                print(f"  niche check stopped ({type(e).__name__}: {str(e)[:80]}); {len(todo) - i} reels left unjudged")
                break
            CACHE.write_text(json.dumps(cache, indent=0, sort_keys=True))
    return {r["code"]: cache.get(r["code"]) for r in reels}
