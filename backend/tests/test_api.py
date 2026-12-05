import importlib

import pytest
from fastapi.testclient import TestClient


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    import shadow.db, shadow.api
    importlib.reload(shadow.db)
    importlib.reload(shadow.api)
    with TestClient(shadow.api.app) as c:
        with shadow.db.db() as conn:
            conn.execute("INSERT INTO videos (id, youtube_id, title, status) VALUES (1, 'abcdefghijk', 'T', 'ready')")
            conn.execute('INSERT INTO segments (id, video_id, idx, start, "end", text) VALUES (1, 1, 0, 0, 2, \'Hello there, my friend.\')')
        yield c


def test_text_attempt_scores_and_shows_on_video(client):
    r = client.post("/api/attempts", data={"segment_id": 1, "mode": "dictation", "text": "hello their my friend"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["score"] < 100 and body["words"][1]["status"] in ("close", "missed")
    seg = client.get("/api/videos/1").json()["segments"][0]
    assert seg["scores"] == {"dictation": body["score"]}


def test_attempt_validation(client):
    assert client.post("/api/attempts", data={"segment_id": 1, "mode": "nope", "text": "x"}).status_code == 400
    assert client.post("/api/attempts", data={"segment_id": 1, "mode": "dictation"}).status_code == 400
    assert client.post("/api/attempts", data={"segment_id": 99, "mode": "cloze", "text": "x"}).status_code == 404


def test_practice_and_stats(client):
    client.post("/api/practice", json={"video_id": 1, "seconds": 30, "day": "2026-12-05"})
    client.post("/api/practice", json={"video_id": 1, "seconds": 45, "day": "2026-12-05"})
    client.post("/api/practice", json={"video_id": 1, "seconds": 9999, "day": "2026-12-06"})  # clamped
    client.post("/api/attempts", data={"segment_id": 1, "mode": "cloze", "text": "Hello there, my friend."})
    s = client.get("/api/stats").json()
    assert s["total_seconds"] == 75 + 600
    assert s["daily"] == [{"day": "2026-12-05", "seconds": 75}, {"day": "2026-12-06", "seconds": 600}]
    v = s["videos"][0]
    assert v["attempts"] == 1 and v["avg_score"] == 100 and v["lines_practised"] == 1 and v["lines_total"] == 1


def test_cloze_scores_only_blanks(client):
    r = client.post("/api/attempts", data={"segment_id": 1, "mode": "cloze", "target": "there friend", "text": "there fiend"}).json()
    assert [w["status"] for w in r["words"]] == ["ok", "close"]


def test_cloze_is_positional(client):
    # wrong first answer must not shift the others (was a sequence-alignment bug)
    r = client.post("/api/attempts", data={"segment_id": 1, "mode": "cloze",
                                           "target": "normal writes little", "text": "writes big litle"}).json()
    assert [w["status"] for w in r["words"]] == ["missed", "missed", "close"]
    r = client.post("/api/attempts", data={"segment_id": 1, "mode": "cloze", "target": "normal writes", "text": "_ Writes"}).json()
    assert [w["status"] for w in r["words"]] == ["missed", "ok"] and r["score"] == 50
