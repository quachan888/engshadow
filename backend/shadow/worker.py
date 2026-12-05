"""Background worker: polls the jobs table and processes one job at a time."""

from __future__ import annotations

import json
import logging
import os
import signal
import time
import traceback

from .db import connect, init_db, tx
from .segmenter import segment
from . import transcripts

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("worker")

POLL_SECONDS = float(os.environ.get("POLL_SECONDS", "2"))
MAX_TRIES = 3  # a job that keeps killing the worker (e.g. out of memory) is given up on
KEEP_AUDIO = os.environ.get("KEEP_AUDIO", "1") == "1"

_stop = False


def _handle_stop(*_):
    global _stop
    _stop = True


def claim_job(conn):
    with tx(conn):
        job = conn.execute(
            "SELECT * FROM jobs WHERE status='queued' ORDER BY id LIMIT 1"
        ).fetchone()
        if not job:
            return None
        conn.execute(
            "UPDATE jobs SET status='running', progress=0, message='Starting', error=NULL, tries=tries+1 WHERE id=?",
            (job["id"],),
        )
        conn.execute("UPDATE videos SET status='processing' WHERE id=?", (job["video_id"],))
        return job


def run_transcribe(conn, job) -> None:
    video = conn.execute("SELECT * FROM videos WHERE id=?", (job["video_id"],)).fetchone()
    last = [0.0]

    def progress(frac: float, message: str) -> None:
        now = time.monotonic()
        if now - last[0] < 0.5 and frac < 1:  # throttle DB writes
            return
        last[0] = now
        conn.execute(
            "UPDATE jobs SET progress=?, message=? WHERE id=?",
            (round(min(max(frac, 0), 1), 3), message, job["id"]),
        )

    progress(0.02, "Fetching video info")
    info = transcripts.fetch_info(video["youtube_id"])
    title, duration = info.get("title"), info.get("duration")
    conn.execute("UPDATE videos SET title=?, duration=? WHERE id=?", (title, duration, video["id"]))

    result = transcripts.from_captions(info, progress)
    if result:
        tokens, source = result
    else:
        log.info("No English captions for %s, using whisper", video["youtube_id"])
        tokens = transcripts.from_whisper(video["youtube_id"], duration, progress)
        source = "whisper"

    progress(0.97, "Splitting into sentences")
    segs = segment(tokens)
    if not segs:
        raise RuntimeError("No speech found in this video")

    with tx(conn):
        conn.execute("DELETE FROM segments WHERE video_id=?", (video["id"],))
        conn.executemany(
            'INSERT INTO segments (video_id, idx, start, "end", text, words_json) VALUES (?,?,?,?,?,?)',
            [
                (video["id"], i, s["start"], s["end"], s["text"], json.dumps(s["words"], separators=(",", ":")))
                for i, s in enumerate(segs)
            ],
        )
        conn.execute("UPDATE videos SET status='ready', source=? WHERE id=?", (source, video["id"]))
        conn.execute(
            "UPDATE jobs SET status='done', progress=1, message=? WHERE id=?",
            (f"{len(segs)} sentences", job["id"]),
        )
    log.info("Video %s ready: %d sentences via %s", video["youtube_id"], len(segs), source)

    if not KEEP_AUDIO:
        for f in transcripts.AUDIO_DIR.glob(f"{video['youtube_id']}.*"):
            f.unlink(missing_ok=True)


def recover(conn) -> None:
    """A crash or restart mid-job leaves it 'running'. Retry it, unless it has
    already crashed the worker MAX_TRIES times (then it would loop forever)."""
    with tx(conn):
        for job in conn.execute("SELECT id, video_id, tries FROM jobs WHERE status='running'").fetchall():
            if job["tries"] >= MAX_TRIES:
                log.error("Job %s crashed the worker %s times, giving up", job["id"], job["tries"])
                conn.execute(
                    "UPDATE jobs SET status='error', error=? WHERE id=?",
                    ("The worker stopped while processing this video (out of memory?). Retry to try again.", job["id"]),
                )
                conn.execute("UPDATE videos SET status='error' WHERE id=?", (job["video_id"],))
            else:
                conn.execute("UPDATE jobs SET status='queued' WHERE id=?", (job["id"],))


def main() -> None:
    signal.signal(signal.SIGTERM, _handle_stop)
    signal.signal(signal.SIGINT, _handle_stop)
    init_db()
    conn = connect()
    recover(conn)
    log.info("Worker started, polling every %ss", POLL_SECONDS)

    while not _stop:
        job = claim_job(conn)
        if not job:
            time.sleep(POLL_SECONDS)
            continue
        log.info("Job %s (%s) for video %s", job["id"], job["type"], job["video_id"])
        try:
            if job["type"] == "transcribe":
                run_transcribe(conn, job)
            else:
                raise RuntimeError(f"Unknown job type {job['type']}")
        except Exception as exc:
            log.error("Job %s failed: %s", job["id"], traceback.format_exc())
            msg = str(exc).replace("ERROR: ", "")[:500]
            conn.execute("UPDATE jobs SET status='error', error=? WHERE id=?", (msg, job["id"]))
            conn.execute("UPDATE videos SET status='error' WHERE id=?", (job["video_id"],))


if __name__ == "__main__":
    main()
