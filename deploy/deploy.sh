#!/usr/bin/env bash
# Usage: deploy/deploy.sh user@host
set -euo pipefail

HOST="${1:?usage: deploy.sh user@host}"
API_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REMOTE=/srv/academic/api

rsync -az --delete \
  --exclude /node_modules --exclude /.git --exclude '/.env*' --exclude /uploads --exclude /.tmp \
  --exclude /.superpowers --exclude /docs --exclude /.claude --exclude /.agents \
  --exclude /deploy/web-dist --exclude /deploy/.env.prod \
  "$API_DIR/" "$HOST:$REMOTE/"

pnpm --dir "$API_DIR/../academic-web" build
# No --delete: tabs opened before the deploy still load their old code-split chunks; prune old files now and then
rsync -az "$API_DIR/../academic-web/dist/" "$HOST:$REMOTE/deploy/web-dist/"

ssh "$HOST" "cd $REMOTE/deploy && docker compose -f compose.prod.yml --env-file .env.prod up -d --build"
