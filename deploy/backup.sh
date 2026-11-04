#!/usr/bin/env bash
set -euo pipefail

DEPLOY_DIR="${DEPLOY_DIR:-/srv/academic/api/deploy}"
BACKUP_DIR="${BACKUP_DIR:-/srv/academic/backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"

cd "$DEPLOY_DIR"
mkdir -p "$BACKUP_DIR"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"

# Dump to .part and rename, so a failed dump never leaves a file that looks complete
docker compose -f compose.prod.yml --env-file .env.prod exec -T postgres pg_dump -U academic -Fc academic > "$BACKUP_DIR/db-$stamp.dump.part"
mv "$BACKUP_DIR/db-$stamp.dump.part" "$BACKUP_DIR/db-$stamp.dump"

docker run --rm -v academic_uploads:/data:ro -v "$BACKUP_DIR":/out alpine tar czf "/out/uploads-$stamp.tar.gz" -C /data .

find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'db-*.dump' -o -name 'uploads-*.tar.gz' \) -mtime +"$KEEP_DAYS" -delete

# Cron has no .env.prod in its environment, so read the one key we need
if [ -z "${HEALTHCHECK_PING_URL+x}" ]; then
  HEALTHCHECK_PING_URL="$(grep '^HEALTHCHECK_PING_URL=' .env.prod | cut -d= -f2- || true)"
fi

used="$(df -P "$BACKUP_DIR" | awk 'NR==2 { gsub("%", "", $5); print $5 }')"
if [ -n "$HEALTHCHECK_PING_URL" ]; then
  if [ "$used" -gt 80 ]; then
    curl -fsS -m 10 --retry 3 "$HEALTHCHECK_PING_URL/fail" > /dev/null
  else
    curl -fsS -m 10 --retry 3 "$HEALTHCHECK_PING_URL" > /dev/null
  fi
fi
