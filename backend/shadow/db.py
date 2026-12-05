"""SQLite access shared by the app and the worker.

Both processes open the same file, so WAL mode + busy_timeout are required to
avoid "database is locked" errors.
"""

import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path

DATA_DIR = Path(os.environ.get("DATA_DIR", Path(__file__).resolve().parents[2] / "data"))
DB_PATH = DATA_DIR / "shadow.db"

SCHEMA = """
CREATE TABLE IF NOT EXISTS videos (
    id          INTEGER PRIMARY KEY,
    youtube_id  TEXT NOT NULL UNIQUE,
    title       TEXT,
    duration    REAL,
    status      TEXT NOT NULL DEFAULT 'queued',   -- queued | processing | ready | error
    source      TEXT,                             -- captions | auto_captions | whisper
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS segments (
    id          INTEGER PRIMARY KEY,
    video_id    INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    idx         INTEGER NOT NULL,
    start       REAL NOT NULL,
    "end"       REAL NOT NULL,
    text        TEXT NOT NULL,
    words_json  TEXT
);
CREATE INDEX IF NOT EXISTS segments_video ON segments(video_id, idx);

CREATE TABLE IF NOT EXISTS attempts (
    id              INTEGER PRIMARY KEY,
    segment_id      INTEGER NOT NULL REFERENCES segments(id) ON DELETE CASCADE,
    mode            TEXT NOT NULL,
    score           REAL,
    recording_path  TEXT,
    transcript      TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS jobs (
    id          INTEGER PRIMARY KEY,
    video_id    INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    type        TEXT NOT NULL DEFAULT 'transcribe',
    status      TEXT NOT NULL DEFAULT 'queued',   -- queued | running | done | error
    progress    REAL NOT NULL DEFAULT 0,          -- 0..1
    message     TEXT,                             -- human-readable stage
    error       TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status, id);
CREATE INDEX IF NOT EXISTS attempts_segment ON attempts(segment_id, mode, id);

-- Practice time, accumulated by the browser per video per day.
CREATE TABLE IF NOT EXISTS practice (
    video_id    INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    day         TEXT NOT NULL,                    -- YYYY-MM-DD (local time of the browser)
    seconds     REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (video_id, day)
);
"""


def connect() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=30, isolation_level=None)  # autocommit
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=30000")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA synchronous=NORMAL")
    return conn


@contextmanager
def db():
    conn = connect()
    try:
        yield conn
    finally:
        conn.close()


@contextmanager
def tx(conn: sqlite3.Connection):
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        raise


MIGRATIONS = [
    # (table, column, definition) added after the first release
    ("jobs", "tries", "INTEGER NOT NULL DEFAULT 0"),
]


def init_db() -> None:
    with db() as conn:
        conn.executescript(SCHEMA)
        for table, column, definition in MIGRATIONS:
            cols = {r["name"] for r in conn.execute(f"PRAGMA table_info({table})")}
            if column not in cols:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")
