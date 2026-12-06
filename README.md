# Shadowing

Private English shadowing app. Paste a YouTube link → sentence-by-sentence transcript → listen, repeat, compare.

## Run with Docker (server or Mac)

```bash
docker compose up -d --build
```

App on `http://localhost:8000`. Data (SQLite, audio, whisper model cache) lives in `./data`.

### Expose with Cloudflare Tunnel (Zero Trust)

Cloudflare gives you HTTPS, which the browser needs for the microphone. Port 8000 is bound to 127.0.0.1 only;
the tunnel reaches the app over a shared Docker network instead.

1. On the server, find the network your `cloudflared` container is on:
   ```bash
   docker inspect cloudflared --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}'
   ```
   If it says `host`, skip step 2 and use `http://localhost:8000` as the service URL in step 3.
2. Tell compose to join it, then restart:
   ```bash
   echo "TUNNEL_NETWORK=<network from step 1>" >> .env
   echo "COMPOSE_FILE=docker-compose.yml:docker-compose.cloudflare.yml" >> .env
   docker compose up -d
   ```
3. In Cloudflare Zero Trust → Networks → Tunnels → your tunnel → **Public hostname** → Add:
   subdomain e.g. `shadow`, service **HTTP** `engshadow-app:8000`.
4. **Protect it** (the app has no login of its own): Zero Trust → Access → Applications → Add →
   Self-hosted, same hostname, policy *Allow* → *Emails* → your email.

Then open `https://shadow.<your-domain>`.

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
3. Otherwise: download audio, transcribe with faster-whisper `base.en` int8 on CPU, in ~10 min chunks so long videos fit in memory (model freed after each job).

Words are then re-segmented into sentences (`backend/shadow/segmenter.py`).

## Practice modes

Switch with the tabs above the transcript, or keys **1–4**.

| Mode | What happens | Scored by |
| --- | --- | --- |
| **Shadow** | Line plays → pause → you repeat (recorded) → your take → original | Whisper transcribes your take, word diff vs the line |
| **Simultaneous** | You speak *along with* the line while it plays (headphones required) | Same as Shadow |
| **Dictation** | Line plays, text hidden; type what you heard | Word diff of what you typed |
| **Fill-in** | 1–3 key words per line are blanked; fill them in | Each blank vs its hidden word |

Words come back green (right), yellow underlined (almost: typo / near-miss) or red struck-through (missed).
Your latest score per line and mode is shown next to it. Practice time and averages are on the **Stats** page.

Scoring runs in the `app` container with faster-whisper (`SCORE_MODEL`, default `base.en`).
The model loads on the first recording (~1 s) and unloads after 10 idle minutes.

## Keyboard shortcuts

Speaking modes (Shadow / Simultaneous):

| Key | Action |
| --- | --- |
| ← / → (A / D) | Previous / next line |
| Space | Play / pause |
| R (↓) | Replay current line |
| S (Enter) | Start the drill on this line. While recording: finish early |
| Esc | Cancel |
| L / P / N | Loop line / auto-pause after each line / auto-next line after each take |
| [ / ] | Slower / faster (0.5–1.25×) |
| 1–4 | Switch mode |

Typing modes (Dictation / Fill-in):

| Key | Action |
| --- | --- |
| ↑ / ↓ | Previous / next line (plays it) |
| Tab | Replay the line |
| Enter | Check (Fill-in: next blank, then check) · after checking: next line |
| Esc | Leave the input (then 1–4 switches mode) |

Use headphones when recording.

## Troubleshooting

- **Video fails with a YouTube/yt-dlp error**: `docker compose restart worker` (it updates yt-dlp on start), then hit Retry.
- **A video keeps failing with "worker stopped… out of memory?"**: the worker gives up after 3 crashes on the same video. Raise the worker's `mem_limit` or lower `WHISPER_CHUNK_SECONDS`, then Retry.
- **Mic doesn't work**: must be HTTPS (Tailscale URL) or localhost; allow mic in the browser's site settings.
