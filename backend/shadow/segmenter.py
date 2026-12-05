"""Turn timed words into full sentences with start/end times.

Input is a flat list of tokens: {"w": str, "s": float, "e": float}.
Sources produce tokens differently:
  * whisper / auto-captions: real per-word timings
  * manual captions: cue-level timings, spread across words by character length
"""

from __future__ import annotations

import html
import re

Token = dict  # {"w": str, "s": float, "e": float}

ABBREVIATIONS = {
    "mr.", "mrs.", "ms.", "dr.", "prof.", "sr.", "jr.", "st.", "vs.", "etc.",
    "e.g.", "i.e.", "u.s.", "u.k.", "a.m.", "p.m.", "no.", "inc.", "ltd.", "co.",
}

TERMINAL_RE = re.compile(r"[.?!…]+[\"'”’)\]]*$")
SOFT_BREAK_RE = re.compile(r"[,;:—–-][\"'”’)\]]*$")
NOISE_RE = re.compile(r"\[[^\]]*\]|\([^)]*(music|applause|laughter|laughs|inaudible)[^)]*\)|♪+|^>>|\s>>", re.I)

MAX_WORDS = 28
MAX_SECONDS = 12.0
MIN_WORDS = 3


def clean_text(text: str) -> str:
    text = html.unescape(text).replace("\n", " ")
    text = NOISE_RE.sub(" ", text)
    text = re.sub(r"^\s*-\s+", "", text)  # dialogue dash at cue start
    return re.sub(r"\s+", " ", text).strip()


def cues_to_tokens(cues: list[tuple[float, float, str]]) -> list[Token]:
    """Cue-level captions -> words, timing spread proportionally to character length."""
    tokens: list[Token] = []
    prev_end = 0.0
    for start, end, text in cues:
        words = clean_text(text).split()
        if not words:
            continue
        start = max(start, prev_end)  # manual cues sometimes overlap
        if end <= start:
            end = start + 0.3 * len(words)
        total = sum(len(w) + 1 for w in words)
        t = start
        for w in words:
            dur = (end - start) * (len(w) + 1) / total
            tokens.append({"w": w, "s": round(t, 3), "e": round(t + dur, 3)})
            t += dur
        prev_end = end
    return tokens


def _is_terminal(word: str) -> bool:
    if not TERMINAL_RE.search(word):
        return False
    lw = word.lower().strip("\"'”’)]")
    if lw in ABBREVIATIONS:
        return False
    if re.fullmatch(r"(?:[a-z]\.){1,3}", lw):  # initials like "J." or "U.S."
        return False
    return True


def looks_punctuated(tokens: list[Token]) -> bool:
    if not tokens:
        return False
    terminals = sum(1 for t in tokens if _is_terminal(t["w"]))
    return terminals >= max(1, len(tokens) / 40)


def _make_segment(words: list[Token]) -> dict:
    return {
        "start": words[0]["s"],
        "end": words[-1]["e"],
        "text": " ".join(w["w"] for w in words),
        "words": words,
    }


def segment(tokens: list[Token]) -> list[dict]:
    tokens = [t for t in tokens if t["w"].strip()]
    if not tokens:
        return []
    punctuated = looks_punctuated(tokens)
    # Without punctuation (raw auto-captions) we rely on pauses.
    pause_split = 1.2 if punctuated else 0.55
    pause_min_words = MIN_WORDS if punctuated else 5

    sentences: list[list[Token]] = []
    cur: list[Token] = []

    for i, tok in enumerate(tokens):
        cur.append(tok)
        nxt = tokens[i + 1] if i + 1 < len(tokens) else None
        gap = (nxt["s"] - tok["e"]) if nxt else 0.0

        if nxt is None:
            break
        if punctuated and _is_terminal(tok["w"]) and len(cur) >= 2:
            sentences.append(cur)
            cur = []
            continue
        # In punctuated text a pause only ends a sentence if the next word looks
        # like a new one (capitalized), unless the pause is very long.
        new_sentence = not punctuated or nxt["w"][:1].isupper() or gap >= 3.0
        if gap >= pause_split and len(cur) >= pause_min_words and new_sentence:
            sentences.append(cur)
            cur = []
            continue
        if len(cur) >= MAX_WORDS or (cur[-1]["e"] - cur[0]["s"]) >= MAX_SECONDS:
            # Too long: break at the last comma-like mark, else right here.
            cut = None
            for j in range(len(cur) - 2, 3, -1):
                if SOFT_BREAK_RE.search(cur[j]["w"]):
                    cut = j + 1
                    break
            if cut is None:
                # pick the largest pause inside the run
                gaps = [(cur[j + 1]["s"] - cur[j]["e"], j + 1) for j in range(3, len(cur) - 2)]
                cut = max(gaps)[1] if gaps else len(cur)
            sentences.append(cur[:cut])
            cur = cur[cut:]

    if cur:
        sentences.append(cur)

    # Merge fragments that are too short to practise on their own.
    merged: list[list[Token]] = []
    for s in sentences:
        if (
            merged
            and len(s) < MIN_WORDS
            and s[0]["s"] - merged[-1][-1]["e"] < 1.0
            and len(merged[-1]) + len(s) <= MAX_WORDS + 6
        ):
            merged[-1].extend(s)
        else:
            merged.append(s)
    if len(merged) > 1 and len(merged[0]) < MIN_WORDS and merged[1][0]["s"] - merged[0][-1]["e"] < 1.0:
        merged[1] = merged[0] + merged[1]
        merged.pop(0)

    segs = [_make_segment(s) for s in merged]
    if not punctuated:
        for s in segs:
            s["text"] = s["text"][:1].upper() + s["text"][1:]
    return segs
