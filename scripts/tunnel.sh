#!/usr/bin/env bash
# Expose the local API publicly over ngrok. Set NGROK_DOMAIN to use your reserved/static domain
# (recommended: the URL then never changes between restarts).
set -euo pipefail
PORT="${PORT:-3000}"
if [ -n "${NGROK_DOMAIN:-}" ]; then
  exec ngrok http "$PORT" --url "https://$NGROK_DOMAIN"
else
  exec ngrok http "$PORT"
fi
