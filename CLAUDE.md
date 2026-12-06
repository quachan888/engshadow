# Shadowing App — Project Brief

Personal English shadowing web app (like the 4You app). Paste a YouTube link, get a sentence-by-sentence transcript, practice listening + speaking. Single user, private. No translation for now.

## Target deployment
- Production: home Docker server — Intel N95, 6 GB RAM, **no GPU**, Linux amd64.
- Dev: MacBook Air (Apple Silicon). Images must build for both arm64 and amd64.
- Access via **Cloudflare Tunnel (Zero Trust)** — not Tailscale. The existing `cloudflared` container reaches the app over a shared Docker network (`docker-compose.cloudflare.yml`, `TUNNEL_NETWORK` in `.env`) at `http://engshadow-app:8000`; host port 8000 stays bound to 127.0.0.1. HTTPS from Cloudflare (needed for mic). Hostname must be protected by a Cloudflare Access policy (the app has no auth). No Caddy, no LAN exposure.

## Stack
- Frontend: React + Vite + Tailwind (built and served by FastAPI as static files).
- Backend: Python FastAPI.
- DB: SQLite. Storage: one `/data` volume (sqlite, downloaded audio, user recordings).
- Worker: separate container, polls a jobs table in SQLite, one job at a time (no Redis — save RAM).
- Transcripts: YouTube manual captions first (yt-dlp / youtube-transcript-api); fallback = yt-dlp audio + `faster-whisper` `base.en` int8 on CPU. Re-segment into full sentences with start/end times.
- Total RAM target: ~1.5–2 GB.

## Containers (docker-compose)
- `app` — FastAPI + built frontend, port 8000
- `worker` — yt-dlp + faster-whisper
- volume `./data:/data`

## Data model
```
videos(id, youtube_id, title, duration, status, source[captions|auto_captions|whisper], created_at)
segments(id, video_id, idx, start, end, text, words_json)
attempts(id, segment_id, mode, score, recording_path, transcript, created_at)
jobs(id, video_id, type, status, progress, message, error, tries, created_at)
practice(video_id, day, seconds)            -- practice time per video per day (Phase 2)
```

## API
```
POST /api/videos {url}        → create video + job
GET  /api/videos              → library
GET  /api/videos/:id          → status/progress + segments
POST /api/attempts (multipart: segment_id, mode, audio | text [+ target for cloze]) → transcript + word diff + score
POST /api/practice {video_id, seconds, day}
GET  /api/stats
```

Status: Phase 1 and Phase 2 built. Scoring runs in the `app` container (faster-whisper, lazy-loaded, unloads after 10 min idle) so a score is one request; transcription stays in `worker`.

## Phase 1 — core shadowing (build this first)
1. Paste YouTube link → background job → progress bar.
2. Layout like 4You: YouTube IFrame player on top, scrolling subtitle list below, current line auto-highlighted.
3. Tap line to seek; loop current line; speed 0.5–1.25×; keyboard shortcuts (prev / next / replay / record).
4. Delay shadowing: play line → auto-pause → record mic (MediaRecorder, duration ≈ line length × 1.5) → play my recording, then original line.
5. Library page of processed videos.

## Phase 2 — feedback & drills
6. Score recording: faster-whisper transcribes the clip → word diff vs original (green/red words) + % score.
7. Dictation: listen, type, check.
8. Fill-in-the-blank: hide 1–3 key words per line.
9. Simultaneous shadowing mode.
10. Stats: minutes practiced, average score per video.

## Notes
- Downloading YouTube audio is against YouTube ToS — keep this app private.
- Recommend headphones while recording (mic picks up video audio).
- Desktop browser is the main target; no PWA/iPhone work.
