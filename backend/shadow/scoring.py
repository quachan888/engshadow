"""Speech-to-text for scoring short recordings.

Runs inside the app process so a score comes back in one request. The model is
loaded on first use and unloaded after IDLE_SECONDS without use, so the app
idles at ~40 MB and holds ~350 MB only while you're practising.
"""

from __future__ import annotations

import gc
import logging
import os
import threading
import time

from .db import DATA_DIR

log = logging.getLogger(__name__)

MODEL_NAME = os.environ.get("SCORE_MODEL", os.environ.get("WHISPER_MODEL", "base.en"))
THREADS = int(os.environ.get("SCORE_THREADS", "4"))
IDLE_SECONDS = int(os.environ.get("SCORE_IDLE_SECONDS", "600"))

_lock = threading.Lock()
_model = None
_last_used = 0.0
_reaper: threading.Thread | None = None


def _reap() -> None:
    global _model
    while True:
        time.sleep(30)
        with _lock:
            if _model is not None and time.monotonic() - _last_used > IDLE_SECONDS:
                log.info("Unloading scoring model after %ss idle", IDLE_SECONDS)
                _model = None
                gc.collect()


def _get_model():
    global _model, _reaper
    if _model is None:
        from faster_whisper import WhisperModel

        t = time.monotonic()
        _model = WhisperModel(
            MODEL_NAME,
            device="cpu",
            compute_type="int8",
            cpu_threads=THREADS,
            download_root=str(DATA_DIR / "models"),
        )
        log.info("Loaded scoring model %s in %.1fs", MODEL_NAME, time.monotonic() - t)
        if _reaper is None:
            _reaper = threading.Thread(target=_reap, daemon=True)
            _reaper.start()
    return _model


def transcribe(path: str) -> str:
    """Transcribe a short clip. Deliberately no initial_prompt with the expected
    text: that would bias whisper toward 'hearing' the right words."""
    global _last_used
    with _lock:  # one at a time; CPU is the bottleneck anyway
        model = _get_model()
        segments, _ = model.transcribe(
            path,
            language="en",
            beam_size=5,
            # Skip non-speech (silence, breathing, background) so whisper doesn't
            # hallucinate words from noise; padding keeps word edges intact.
            vad_filter=True,
            vad_parameters={"speech_pad_ms": 300, "min_silence_duration_ms": 500},
            condition_on_previous_text=False,
            without_timestamps=True,
        )
        text = " ".join(s.text.strip() for s in segments).strip()
        _last_used = time.monotonic()
        return text
