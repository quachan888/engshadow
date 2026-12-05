"""Word-level comparison of an attempt (speech transcript or typed text) against the original line."""

from __future__ import annotations

import re
from difflib import SequenceMatcher

ONES = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split()
TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()


def num_to_words(n: int) -> str:
    if n < 20:
        return ONES[n]
    if n < 100:
        return TENS[n // 10] + ("" if n % 10 == 0 else " " + ONES[n % 10])
    if n < 1000:
        rest = n % 100
        return ONES[n // 100] + " hundred" + ("" if rest == 0 else " " + num_to_words(rest))
    if n < 1_000_000:
        rest = n % 1000
        return num_to_words(n // 1000) + " thousand" + ("" if rest == 0 else " " + num_to_words(rest))
    return str(n)


def norm_token(word: str) -> list[str]:
    """One displayed word -> zero or more comparable tokens."""
    w = word.lower().replace("’", "'")
    w = re.sub(r"(?<=\d),(?=\d{3})", "", w)  # 1,000 -> 1000
    out: list[str] = []
    for part in re.split(r"[-–—/]", w):
        part = re.sub(r"[^a-z0-9']", "", part).strip("'")
        if not part:
            continue
        if part.isdigit() and len(part) <= 6:
            out.extend(num_to_words(int(part)).split())
        else:
            out.append(part.replace("'", ""))
    return out


def tokenize(text: str) -> list[tuple[str, int]]:
    """-> [(token, index_of_display_word)]"""
    toks: list[tuple[str, int]] = []
    for i, w in enumerate(text.split()):
        for t in norm_token(w):
            toks.append((t, i))
    return toks


def similar(a: str, b: str) -> float:
    return SequenceMatcher(None, a, b).ratio()


def compare(reference: str, attempt: str) -> dict:
    """
    Returns:
      words: [{w, status}] for every display word of the reference, status in ok|close|missed
      extra: words the attempt had that aren't in the reference
      score: 0..100
    """
    ref_words = reference.split()
    ref = tokenize(reference)
    hyp = tokenize(attempt)
    status = ["ok"] * len(ref)  # per reference token
    extra: list[str] = []
    hyp_words = attempt.split()

    sm = SequenceMatcher(None, [t for t, _ in ref], [t for t, _ in hyp], autojunk=False)
    for op, i1, i2, j1, j2 in sm.get_opcodes():
        if op == "equal":
            continue
        if op == "replace":
            # pair up tokens; near-misses (typos, accents) count as "close"
            n = min(i2 - i1, j2 - j1)
            for k in range(i2 - i1):
                if k < n and similar(ref[i1 + k][0], hyp[j1 + k][0]) >= 0.75:
                    status[i1 + k] = "close"
                else:
                    status[i1 + k] = "missed"
            for k in range(n, j2 - j1):
                extra.append(hyp_words[hyp[j1 + k][1]])
        elif op == "delete":
            for k in range(i1, i2):
                status[k] = "missed"
        elif op == "insert":
            for k in range(j1, j2):
                extra.append(hyp_words[hyp[k][1]])

    # Roll token statuses up to display words (a word is only as good as its worst token).
    rank = {"ok": 0, "close": 1, "missed": 2}
    word_status = ["ok"] * len(ref_words)
    has_token = [False] * len(ref_words)
    for (tok, wi), st in zip(ref, status):
        has_token[wi] = True
        if rank[st] > rank[word_status[wi]]:
            word_status[wi] = st

    points = {"ok": 1.0, "close": 0.75, "missed": 0.0}
    counted = [st for st, h in zip(word_status, has_token) if h]
    score = round(100 * sum(points[s] for s in counted) / len(counted)) if counted else 0
    # Lots of extra words (rambling) cost a little too.
    if counted and extra:
        score = max(0, score - round(50 * len(extra) / len(counted)))

    return {
        "words": [{"w": w, "status": st} for w, st in zip(ref_words, word_status)],
        "extra": extra,
        "score": score,
    }


def compare_blanks(targets: list[str], answers: list[str]) -> dict:
    """Fill-in-the-blank: answer k is checked against hidden word k only (no alignment)."""
    words = []
    points = {"ok": 1.0, "close": 0.75, "missed": 0.0}
    for k, target in enumerate(targets):
        want = "".join(norm_token(target))
        got = "".join(norm_token(answers[k])) if k < len(answers) else ""
        if got and got == want:
            st = "ok"
        elif got and similar(got, want) >= 0.75:
            st = "close"
        else:
            st = "missed"
        words.append({"w": target, "status": st})
    score = round(100 * sum(points[w["status"]] for w in words) / len(words)) if words else 0
    return {"words": words, "extra": [], "score": score}
