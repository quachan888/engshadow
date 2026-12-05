"""Fetch a transcript for a YouTube video.

Order of preference:
  1. Manual English captions (human-written, punctuated)
  2. YouTube auto-captions in the original English (word-level timing)
  3. Download audio + faster-whisper base.en int8 on CPU
"""

from __future__ import annotations

import gc
import json
import logging
import os
from typing import Callable

import yt_dlp

from .db import DATA_DIR
from .segmenter import Token, cues_to_tokens, looks_punctuated

log = logging.getLogger(__name__)

Progress = Callable[[float, str], None]

AUDIO_DIR = DATA_DIR / "audio"
WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "base.en")
WHISPER_THREADS = int(os.environ.get("WHISPER_THREADS", "4"))
# Auto-captions are often unpunctuated, which makes sentence splitting poor.
#   punctuated (default): use them only if they contain punctuation, else whisper
#   always / never
AUTO_CAPTIONS = os.environ.get("AUTO_CAPTIONS", "punctuated")

YDL_BASE = {"quiet": True, "no_warnings": True, "noprogress": True, "noplaylist": True}


def fetch_info(youtube_id: str) -> dict:
    with yt_dlp.YoutubeDL({**YDL_BASE, "skip_download": True}) as ydl:
        return ydl.extract_info(f"https://www.youtube.com/watch?v={youtube_id}", download=False)


def _pick_track(tracks: dict, keys: list[str]) -> str | None:
    for key in keys:
        for fmt in tracks.get(key) or []:
            if fmt.get("ext") == "json3":
                return fmt["url"]
    return None


def _english_keys(tracks: dict) -> list[str]:
    preferred = ["en", "en-US", "en-GB", "en-CA", "en-AU"]
    others = sorted(k for k in tracks if k.lower().startswith("en") and k not in preferred)
    return preferred + others


def _download_json(url: str) -> dict:
    with yt_dlp.YoutubeDL(YDL_BASE) as ydl:
        return json.loads(ydl.urlopen(url).read().decode("utf-8"))


def parse_json3(data: dict) -> tuple[list[Token], bool]:
    """Returns (tokens, has_word_timing)."""
    events = [e for e in data.get("events", []) if e.get("segs")]
    word_level = any("tOffsetMs" in seg for e in events for seg in e["segs"])

    if not word_level:
        cues = []
        for e in events:
            text = "".join(s.get("utf8", "") for s in e["segs"])
            start = e.get("tStartMs", 0) / 1000
            end = start + e.get("dDurationMs", 0) / 1000
            if text.strip():
                cues.append((start, end, text))
        return cues_to_tokens(cues), False

    # Auto-captions: each seg is a word with an offset from the event start.
    raw: list[tuple[float, float, str]] = []  # (start, event_end, word)
    for e in events:
        ev_start = e.get("tStartMs", 0)
        ev_end = (ev_start + e.get("dDurationMs", 0)) / 1000
        for seg in e["segs"]:
            w = seg.get("utf8", "").strip()
            if not w or w.startswith("["):
                continue
            raw.append(((ev_start + seg.get("tOffsetMs", 0)) / 1000, ev_end, w))
    raw.sort(key=lambda r: r[0])
    tokens: list[Token] = []
    for i, (s, ev_end, w) in enumerate(raw):
        nxt = raw[i + 1][0] if i + 1 < len(raw) else ev_end
        e = min(nxt, ev_end) if nxt > s else ev_end
        e = min(max(e, s + 0.1), s + 1.5)  # a single word rarely lasts > 1.5s
        tokens.append({"w": w, "s": round(s, 3), "e": round(e, 3)})
    return tokens, True


def from_captions(info: dict, progress: Progress) -> tuple[list[Token], str] | None:
    manual = info.get("subtitles") or {}
    url = _pick_track(manual, _english_keys(manual))
    if url:
        progress(0.3, "Downloading captions")
        tokens, _ = parse_json3(_download_json(url))
        if tokens:
            return tokens, "captions"

    auto = info.get("automatic_captions") or {}
    lang = (info.get("language") or "").lower()
    keys = ["en-orig"]
    if not lang or lang.startswith("en"):
        keys.append("en")  # otherwise "en" is a machine translation
    url = _pick_track(auto, keys) if AUTO_CAPTIONS != "never" else None
    if url:
        progress(0.3, "Downloading auto-captions")
        tokens, _ = parse_json3(_download_json(url))
        if tokens and (AUTO_CAPTIONS == "always" or looks_punctuated(tokens)):
            return tokens, "auto_captions"
        log.info("Auto-captions are unpunctuated; falling back to whisper")
    return None


def download_audio(youtube_id: str, progress: Progress) -> str:
    AUDIO_DIR.mkdir(parents=True, exist_ok=True)

    def hook(d):
        if d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate")
            if total:
                progress(0.05 + 0.25 * d.get("downloaded_bytes", 0) / total, "Downloading audio")

    opts = {
        **YDL_BASE,
        "format": "bestaudio[ext=m4a]/bestaudio",
        "outtmpl": str(AUDIO_DIR / "%(id)s.%(ext)s"),
        "progress_hooks": [hook],
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(f"https://www.youtube.com/watch?v={youtube_id}", download=True)
        return ydl.prepare_filename(info)


CHUNK_SECONDS = int(os.environ.get("WHISPER_CHUNK_SECONDS", "600"))
SR = 16000


def chunk_bounds(audio, chunk_s: int = CHUNK_SECONDS, search_s: int = 5) -> list[int]:
    """Sample offsets splitting audio into ~chunk_s pieces, each cut at the
    quietest 50 ms near the target so no word gets sliced in half."""
    import numpy as np

    n = len(audio)
    cuts = [0]
    pos = chunk_s * SR
    while pos < n - 60 * SR:  # don't leave a tiny last chunk
        lo, hi = max(pos - search_s * SR, 0), min(pos + search_s * SR, n)
        frame = SR // 20
        k = (hi - lo) // frame
        win = audio[lo : lo + k * frame].reshape(k, frame)
        cut = lo + int(np.argmin((win**2).mean(axis=1))) * frame + frame // 2
        cuts.append(cut)
        pos = cut + chunk_s * SR
    cuts.append(n)
    return cuts


def from_whisper(youtube_id: str, duration: float | None, progress: Progress) -> list[Token]:
    path = download_audio(youtube_id, progress)
    progress(0.3, "Loading speech model")
    from faster_whisper import WhisperModel  # heavy import, only when needed
    from faster_whisper.audio import decode_audio

    model = WhisperModel(
        WHISPER_MODEL,
        device="cpu",
        compute_type="int8",
        cpu_threads=WHISPER_THREADS,
        download_root=str(DATA_DIR / "models"),
    )
    try:
        progress(0.3, "Preparing audio")
        audio = decode_audio(path, sampling_rate=SR)  # float32 mono, ~3.8 MB per minute
        total = len(audio) / SR or duration or 1
        cuts = chunk_bounds(audio)
        tokens: list[Token] = []
        # Long videos are transcribed in chunks: whisper's VAD + feature buffers
        # for a whole hour of audio blow past the worker's memory limit.
        for a, b in zip(cuts, cuts[1:]):
            offset = a / SR
            segments, _ = model.transcribe(
                audio[a:b], language="en", word_timestamps=True, vad_filter=True, beam_size=5
            )
            for seg in segments:  # generator: transcription happens while iterating
                for w in seg.words or []:
                    word = w.word.strip()
                    if word:
                        tokens.append({"w": word, "s": round(w.start + offset, 3), "e": round(w.end + offset, 3)})
                progress(0.3 + 0.65 * min((offset + seg.end) / total, 1), "Transcribing audio")
        return tokens
    finally:
        del model  # free the model right away; worker idles at near-zero RAM
        gc.collect()
