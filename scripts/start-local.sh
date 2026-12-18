#!/usr/bin/env bash
# Start Postgres + Redis (Homebrew), build, and run Tomato Live in production mode.
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f .env ] || { cp .env.example .env; echo "Created .env from .env.example — review it."; }

if [ -s "$HOME/.nvm/nvm.sh" ]; then source "$HOME/.nvm/nvm.sh"; nvm use >/dev/null 2>&1 || true; fi
node -v | grep -qE '^v(2[0-9])' || { echo "Node 20+ required (found $(node -v))"; exit 1; }

PGDATA="${PGDATA:-/opt/homebrew/var/postgresql@14}"
if ! pg_isready -q; then
  echo "Starting Postgres..."
  pg_ctl -D "$PGDATA" -l "$PGDATA/server.log" start >/dev/null
  for _ in $(seq 1 20); do pg_isready -q && break; sleep 0.5; done
fi
createdb tomato 2>/dev/null || true

if ! redis-cli ping >/dev/null 2>&1; then
  echo "Starting Redis..."
  redis-server --daemonize yes --maxmemory-policy noeviction >/dev/null
fi

[ -d node_modules ] || npm ci
npm run build
mkdir -p logs
echo "Tomato Live on http://localhost:${PORT:-3000}  (docs: /docs, logs: logs/server.log)"
exec node dist/server.js 2>&1 | tee -a logs/server.log
