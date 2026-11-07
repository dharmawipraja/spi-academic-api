#!/usr/bin/env bash
# Usage: deploy/deploy.sh user@host
set -euo pipefail

HOST="${1:?usage: deploy.sh user@host}"
API_DIR="$(cd "$(dirname "$0")/.." && pwd)"
WEB_DIR="$(cd "$API_DIR/../academic-web" && pwd)"
REMOTE=/srv/academic/api

# Only committed code goes out, so the version below says exactly what's running
for repo in "$API_DIR" "$WEB_DIR"; do
  if [ -n "$(git -C "$repo" status --porcelain)" ]; then
    echo "$repo has uncommitted changes. Commit or stash them first." >&2
    exit 1
  fi
done
# Also the image tag and the web build's folder, so only letters, digits, '.', '_' and '-'
VERSION="api-$(git -C "$API_DIR" rev-parse --short HEAD).web-$(git -C "$WEB_DIR" rev-parse --short HEAD)"

# Typecheck, tests and the dependency audit; the web check also builds dist/
pnpm --dir "$API_DIR" check
pnpm --dir "$WEB_DIR" check

rsync -az --delete \
  --exclude /node_modules --exclude /.git --exclude '/.env*' --exclude /uploads --exclude /.tmp \
  --exclude /.superpowers --exclude /docs --exclude /.claude --exclude /.agents \
  --exclude /deploy/web-dist --exclude /deploy/web-releases --exclude /deploy/.env.prod --exclude /deploy/.env.db \
  "$API_DIR/" "$HOST:$REMOTE/"

# Each release keeps its own web build, so release.sh can switch back to it
ssh "$HOST" mkdir -p "$REMOTE/deploy/web-releases"
rsync -az --delete "$WEB_DIR/dist/" "$HOST:$REMOTE/deploy/web-releases/$VERSION/"

ssh "$HOST" "$REMOTE/deploy/release.sh $VERSION"
echo "Deployed $VERSION"
