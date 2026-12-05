import importlib

import numpy as np


def test_chunk_bounds_cut_at_quiet_points():
    from shadow.transcripts import SR, chunk_bounds
    audio = np.full(SR * 25 * 60, 0.5, dtype=np.float32)  # 25 min of "speech"
    quiet = 10 * 60 * SR + 2 * SR  # silence at 10:02
    audio[quiet : quiet + SR // 10] = 0
    cuts = chunk_bounds(audio)
    assert cuts[0] == 0 and cuts[-1] == len(audio) and len(cuts) == 4
    assert quiet <= cuts[1] <= quiet + SR // 10  # snapped into the silence


def test_short_audio_is_one_chunk():
    from shadow.transcripts import SR, chunk_bounds
    assert chunk_bounds(np.zeros(SR * 640, dtype=np.float32)) == [0, SR * 640]


def test_recover_gives_up_after_max_tries(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    import shadow.db, shadow.worker
    importlib.reload(shadow.db)
    importlib.reload(shadow.worker)
    shadow.db.init_db()
    conn = shadow.db.connect()
    conn.execute("INSERT INTO videos (id, youtube_id, status) VALUES (1, 'a', 'processing'), (2, 'b', 'processing')")
    conn.execute("INSERT INTO jobs (id, video_id, status, tries) VALUES (1, 1, 'running', 1), (2, 2, 'running', 3)")
    shadow.worker.recover(conn)
    jobs = {r["id"]: r["status"] for r in conn.execute("SELECT id, status FROM jobs")}
    assert jobs == {1: "queued", 2: "error"}
    assert conn.execute("SELECT status FROM videos WHERE id=2").fetchone()[0] == "error"
