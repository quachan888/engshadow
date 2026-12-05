import json
import os
import re
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .db import db, init_db, tx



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
        video["segments"] = [
            {
                "id": s["id"],
                "idx": s["idx"],
                "start": s["start"],
                "end": s["end"],
                "text": s["text"],
                "words": json.loads(s["words_json"]) if s["words_json"] else None,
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
    return {"ok": True}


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
