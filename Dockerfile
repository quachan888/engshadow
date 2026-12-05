# syntax=docker/dockerfile:1
# Two targets from one file:  app (FastAPI + built frontend)  and  worker (yt-dlp + faster-whisper)

# ---------- frontend build ----------
FROM --platform=$BUILDPLATFORM node:22-alpine AS web
WORKDIR /web
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

# ---------- shared python base ----------
FROM python:3.12-slim AS base
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PIP_NO_CACHE_DIR=1 DATA_DIR=/data
WORKDIR /srv

# ---------- app ----------
FROM base AS app
# The app scores recordings itself (faster-whisper), so it needs the worker deps too.
COPY backend/requirements-app.txt backend/requirements-worker.txt ./
RUN pip install -r requirements-app.txt -r requirements-worker.txt
ENV HF_HOME=/data/models
COPY backend/shadow ./shadow
COPY --from=web /web/dist ./static
ENV STATIC_DIR=/srv/static
EXPOSE 8000
CMD ["uvicorn", "shadow.api:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers"]

# ---------- worker ----------
FROM base AS worker
# yt-dlp uses a JS runtime (deno) to solve YouTube's player challenges
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno
COPY backend/requirements-worker.txt .
RUN pip install -r requirements-worker.txt
COPY backend/shadow ./shadow
COPY docker/worker-entrypoint.sh /entrypoint.sh
ENV HF_HOME=/data/models
ENTRYPOINT ["/entrypoint.sh"]
CMD ["python", "-m", "shadow.worker"]
