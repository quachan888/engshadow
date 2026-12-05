import datetime as dt
import json
import logging
import os
import re
import shutil
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .compare import compare, compare_blanks
from .db import DATA_DIR, db, init_db, tx

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")

RECORDINGS_DIR = DATA_DIR / "recordings"
MODES = {"shadow", "simultaneous", "dictation", "cloze"}
MAX_UPLOAD = 5 * 1024 * 1024  # ~5 min of opus; a line is a few seconds



@asynccontextmanager
async def lifespan(_app):
    init_db()
    yield


app = FastAPI(title="Shadowing", lifespan=lifespan)

STATIC_DIR = Path(os.environ.get("STATIC_DIR", Path(__file__).resolve().parents[1] / "static"))

YT_ID_RE = re.compile(
    r"(?:youtube\.com/(?:watch\?(?:.*&)?v=|embed/|shorts/|live/|v/)|youtu\.be/)([A-Za-z0-9_-]{11})"
)


def parse_youtube_id(url: str) -> str | None:
    url = url.strip()
    if re.fullmatch(r"[A-Za-z0-9_-]{11}", url):
        return url
    m = YT_ID_RE.search(url)
    return m.group(1) if m else None


# ---------- helpers ----------

VIDEO_LIST_SQL = """
SELECT v.*, j.id AS job_id, j.status AS job_status, j.progress, j.message, j.error,
       (SELECT COUNT(*) FROM segments s WHERE s.video_id = v.id) AS segment_count
FROM videos v
LEFT JOIN jobs j ON j.id = (SELECT MAX(id) FROM jobs WHERE video_id = v.id)
"""


def video_row(row) -> dict:
    return {
        "id": row["id"],
        "youtube_id": row["youtube_id"],
        "title": row["title"],
        "duration": row["duration"],
        "status": row["status"],
        "source": row["source"],
        "created_at": row["created_at"],
        "segment_count": row["segment_count"],
        "job": None
        if row["job_id"] is None
        else {
            "id": row["job_id"],
            "status": row["job_status"],
            "progress": row["progress"],
            "message": row["message"],
            "error": row["error"],
        },
    }


def get_video(conn, video_id: int) -> dict:
    row = conn.execute(VIDEO_LIST_SQL + " WHERE v.id = ?", (video_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Video not found")
    return video_row(row)


def enqueue(conn, video_id: int) -> None:
    with tx(conn):
        conn.execute("UPDATE videos SET status='queued' WHERE id=?", (video_id,))
        conn.execute("INSERT INTO jobs (video_id, type) VALUES (?, 'transcribe')", (video_id,))


# ---------- routes ----------


class CreateVideo(BaseModel):
    url: str


@app.post("/api/videos")
def create_video(body: CreateVideo):
    yt_id = parse_youtube_id(body.url)
    if not yt_id:
        raise HTTPException(400, "That doesn't look like a YouTube link")
    with db() as conn:
        row = conn.execute("SELECT id, status FROM videos WHERE youtube_id=?", (yt_id,)).fetchone()
        if row:
            if row["status"] == "error":
                enqueue(conn, row["id"])
            return get_video(conn, row["id"])
        cur = conn.execute("INSERT INTO videos (youtube_id) VALUES (?)", (yt_id,))
        video_id = cur.lastrowid
        enqueue(conn, video_id)
        return get_video(conn, video_id)


@app.get("/api/videos")
def list_videos():
    with db() as conn:
        rows = conn.execute(VIDEO_LIST_SQL + " ORDER BY v.created_at DESC, v.id DESC").fetchall()
        return [video_row(r) for r in rows]


@app.get("/api/videos/{video_id}")
def video_detail(video_id: int):
    with db() as conn:
        video = get_video(conn, video_id)
        segs = conn.execute(
            'SELECT id, idx, start, "end", text, words_json FROM segments WHERE video_id=? ORDER BY idx',
            (video_id,),
        ).fetchall()
        # Latest score per (segment, mode), for the badges next to each line.
        scores: dict[int, dict[str, float]] = {}
        for r in conn.execute(
            """SELECT a.segment_id, a.mode, a.score FROM attempts a
               JOIN segments s ON s.id = a.segment_id
               WHERE s.video_id = ? AND a.score IS NOT NULL
               AND a.id = (SELECT MAX(id) FROM attempts WHERE segment_id = a.segment_id AND mode = a.mode)""",
            (video_id,),
        ):
            scores.setdefault(r["segment_id"], {})[r["mode"]] = r["score"]
        video["segments"] = [
            {
                "id": s["id"],
                "idx": s["idx"],
                "start": s["start"],
                "end": s["end"],
                "text": s["text"],
                "words": json.loads(s["words_json"]) if s["words_json"] else None,
                "scores": scores.get(s["id"], {}),
            }
            for s in segs
        ]
        return video


@app.post("/api/videos/{video_id}/retry")
def retry_video(video_id: int):
    with db() as conn:
        get_video(conn, video_id)
        enqueue(conn, video_id)
        return get_video(conn, video_id)


@app.delete("/api/videos/{video_id}")
def delete_video(video_id: int):
    with db() as conn:
        get_video(conn, video_id)
        conn.execute("DELETE FROM videos WHERE id=?", (video_id,))
    shutil.rmtree(RECORDINGS_DIR / str(video_id), ignore_errors=True)
    return {"ok": True}


@app.post("/api/attempts")
def create_attempt(
    segment_id: int = Form(...),
    mode: str = Form(...),
    text: str | None = Form(None),
    target: str | None = Form(None),
    audio: UploadFile | None = File(None),
):
    """Score an attempt at a line: either a recording (shadow/simultaneous) or typed text.

    For cloze, `target` is the hidden words and `text` the answers, so the score
    only reflects the blanks (not the words that were visible anyway)."""
    if mode not in MODES:
        raise HTTPException(400, f"mode must be one of {sorted(MODES)}")
    if audio is None and text is None:
        raise HTTPException(400, "Send either audio or text")
    with db() as conn:
        seg = conn.execute('SELECT id, video_id, text FROM segments WHERE id=?', (segment_id,)).fetchone()
        if not seg:
            raise HTTPException(404, "Segment not found")
        cur = conn.execute(
            "INSERT INTO attempts (segment_id, mode) VALUES (?, ?)", (segment_id, mode)
        )
        attempt_id = cur.lastrowid

    recording_path = None
    try:
        if audio is not None:
            data = audio.file.read(MAX_UPLOAD + 1)
            if len(data) > MAX_UPLOAD:
                raise HTTPException(413, "Recording too long")
            ext = {"audio/mp4": "m4a", "audio/ogg": "ogg"}.get((audio.content_type or "").split(";")[0], "webm")
            folder = RECORDINGS_DIR / str(seg["video_id"])
            folder.mkdir(parents=True, exist_ok=True)
            path = folder / f"{attempt_id}.{ext}"
            path.write_bytes(data)
            recording_path = str(path.relative_to(DATA_DIR))
            from .scoring import transcribe  # lazy: keeps faster-whisper out of startup

            text = transcribe(str(path))
        if mode == "cloze" and target:
            # one space-separated token per blank, "_" for an empty answer
            answers = [a if a != "_" else "" for a in (text or "").split(" ")]
            result = compare_blanks(target.split(), answers)
        else:
            result = compare(seg["text"], text or "")
    except Exception:
        with db() as conn:
            conn.execute("DELETE FROM attempts WHERE id=?", (attempt_id,))
        raise

    with db() as conn:
        conn.execute(
            "UPDATE attempts SET score=?, transcript=?, recording_path=? WHERE id=?",
            (result["score"], text, recording_path, attempt_id),
        )
    return {"id": attempt_id, "segment_id": segment_id, "mode": mode, "transcript": text, **result}


class Practice(BaseModel):
    video_id: int
    seconds: float
    day: str | None = None  # browser's local date


@app.post("/api/practice")
def add_practice(body: Practice):
    seconds = min(max(body.seconds, 0), 600)  # one flush never covers more than a few minutes
    day = body.day if body.day and re.fullmatch(r"\d{4}-\d{2}-\d{2}", body.day) else dt.date.today().isoformat()
    if seconds:
        with db() as conn:
            conn.execute(
                """INSERT INTO practice (video_id, day, seconds) VALUES (?, ?, ?)
                   ON CONFLICT(video_id, day) DO UPDATE SET seconds = seconds + excluded.seconds""",
                (body.video_id, day, seconds),
            )
    return {"ok": True}


@app.get("/api/stats")
def stats(days: int = 30):
    with db() as conn:
        daily = conn.execute(
            "SELECT day, SUM(seconds) AS seconds FROM practice GROUP BY day ORDER BY day DESC LIMIT ?",
            (max(1, min(days, 365)),),
        ).fetchall()
        total = conn.execute("SELECT COALESCE(SUM(seconds), 0) FROM practice").fetchone()[0]
        modes = conn.execute(
            "SELECT mode, COUNT(*) AS attempts, AVG(score) AS avg_score FROM attempts WHERE score IS NOT NULL GROUP BY mode"
        ).fetchall()
        videos = conn.execute(
            """SELECT v.id, v.youtube_id, v.title,
                      (SELECT COALESCE(SUM(seconds), 0) FROM practice p WHERE p.video_id = v.id) AS seconds,
                      COUNT(a.id) AS attempts, AVG(a.score) AS avg_score,
                      COUNT(DISTINCT a.segment_id) AS lines_practised,
                      (SELECT COUNT(*) FROM segments WHERE video_id = v.id) AS lines_total,
                      MAX(a.created_at) AS last_attempt
               FROM videos v
               LEFT JOIN segments s ON s.video_id = v.id
               LEFT JOIN attempts a ON a.segment_id = s.id AND a.score IS NOT NULL
               GROUP BY v.id
               HAVING seconds > 0 OR attempts > 0
               ORDER BY COALESCE(last_attempt, '') DESC, seconds DESC"""
        ).fetchall()
    return {
        "total_seconds": total,
        "daily": [dict(r) for r in reversed(daily)],
        "modes": [dict(r) for r in modes],
        "videos": [dict(r) for r in videos],
    }


@app.get("/api/health")
def health():
    return {"ok": True}


# ---------- frontend (built SPA) ----------

if STATIC_DIR.is_dir():
    app.mount("/assets", StaticFiles(directory=STATIC_DIR / "assets"), name="assets")

    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str):
        if path.startswith("api/"):
            raise HTTPException(404)
        f = STATIC_DIR / path
        if path and f.is_file() and STATIC_DIR in f.resolve().parents:
            return FileResponse(f)
        return FileResponse(STATIC_DIR / "index.html")
