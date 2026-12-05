# Shadowing

Private English shadowing app. Paste a YouTube link → sentence-by-sentence transcript → listen, repeat, compare.

## Run with Docker (server or Mac)

```bash
docker compose up -d --build
```

App on `http://localhost:8000`. Data (SQLite, audio, whisper model cache) lives in `./data`.

### Expose over Tailscale (HTTPS, needed for the mic)

On the server, once (MagicDNS + HTTPS Certificates enabled in the Tailscale admin):

```bash
tailscale serve --bg 8000
```

Then open `https://<server>.<tailnet>.ts.net`. Port 8000 is bound to 127.0.0.1 only.

### Building on the Mac for the N95 server (amd64)

```bash
docker buildx build --platform linux/amd64 --target app -t shadowing-app .
docker buildx build --platform linux/amd64 --target worker -t shadowing-worker .
```

Or just `git pull && docker compose up -d --build` on the server itself.

## Local development (no Docker)

```bash
cd backend && python3 -m venv .venv && .venv/bin/pip install -r requirements-app.txt -r requirements-worker.txt pytest
cd ../frontend && npm install && npm run build
cd .. && scripts/dev.sh            # API + worker on :8000, serving frontend/dist
```

For hot reload, also run `npm run dev` in `frontend/` and open `http://localhost:5173` (proxies `/api` to :8000).

Tests: `cd backend && .venv/bin/python -m pytest -q`

## How transcripts are made

1. Manual English captions (best: human punctuation).
2. YouTube auto-captions, only if punctuated (`AUTO_CAPTIONS=punctuated|always|never`).
3. Otherwise: download audio, transcribe with faster-whisper `base.en` int8 on CPU (~435 MB RAM while running, freed after each job).

Words are then re-segmented into sentences (`backend/shadow/segmenter.py`).

## Keyboard shortcuts (practice page)

| Key | Action |
| --- | --- |
| ← / → (A / D) | Previous / next line |
| Space | Play / pause |
| R (↓) | Replay current line |
| S (Enter) | Shadow: listen → record → hear yourself → original. Press again to finish recording early |
| Esc | Cancel |
| L / P / N | Loop line / auto-pause after each line / auto-next while shadowing |
| [ / ] | Slower / faster (0.5–1.25×) |

Use headphones when recording.

## Troubleshooting

- **Video fails with a YouTube/yt-dlp error**: `docker compose restart worker` (it updates yt-dlp on start), then hit Retry.
- **Mic doesn't work**: must be HTTPS (Tailscale URL) or localhost; allow mic in the browser's site settings.
