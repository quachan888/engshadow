#!/usr/bin/env bash
# Local run without Docker: API (serving the built frontend) + worker.
# Usage: scripts/dev.sh            (build frontend first: cd frontend && npm run build)
#        For hot reload, also run `npm run dev` in frontend/ and open :5173.
set -euo pipefail
cd "$(dirname "$0")/../backend"
export DATA_DIR="${DATA_DIR:-$PWD/../data}"
export STATIC_DIR="${STATIC_DIR:-$PWD/../frontend/dist}"
.venv/bin/python -m shadow.worker &
WORKER=$!
trap 'kill $WORKER 2>/dev/null' EXIT
.venv/bin/uvicorn shadow.api:app --host 127.0.0.1 --port 8000
