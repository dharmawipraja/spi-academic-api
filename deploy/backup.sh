#!/usr/bin/env bash
set -euo pipefail
umask 077

DEPLOY_DIR="${DEPLOY_DIR:-/srv/academic/api/deploy}"
BACKUP_DIR="${BACKUP_DIR:-/srv/academic/backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"

cd "$DEPLOY_DIR"
install -d -m 700 "$BACKUP_DIR"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"

# Dump to .part and rename, so a failed dump never leaves a file that looks complete
docker compose -f compose.prod.yml --env-file .env.prod exec -T postgres pg_dump -U academic -Fc academic_prod > "$BACKUP_DIR/db-$stamp.dump.part"
[ -s "$BACKUP_DIR/db-$stamp.dump.part" ] || { echo "empty dump" >&2; exit 1; }
mv "$BACKUP_DIR/db-$stamp.dump.part" "$BACKUP_DIR/db-$stamp.dump"

# Before the first deploy starts the API there's no uploads volume yet; docker run would create it unlabelled
if docker volume inspect academic_uploads > /dev/null 2>&1; then
  docker run --rm --user "$(id -u):$(id -g)" -v academic_uploads:/data:ro -v "$BACKUP_DIR":/out alpine:3.20 sh -c 'umask 077 && tar czf "/out/uploads-$1.tar.gz.part" -C /data .' sh "$stamp"
  mv "$BACKUP_DIR/uploads-$stamp.tar.gz.part" "$BACKUP_DIR/uploads-$stamp.tar.gz"
fi

find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'db-*.dump' -o -name 'uploads-*.tar.gz' -o -name '*.part' \) -mtime +"$KEEP_DAYS" -delete

# Cron has no .env.prod in its environment, so read the one key we need
if [ -z "${HEALTHCHECK_PING_URL+x}" ]; then
  # Docker Compose accepts quoted values and CRLF files; curl doesn't
  HEALTHCHECK_PING_URL="$(grep '^HEALTHCHECK_PING_URL=' .env.prod | cut -d= -f2- | tr -d "\r\"'" || true)"
fi
HEALTHCHECK_PING_URL="${HEALTHCHECK_PING_URL%/}" # a trailing slash would make the fail ping .../uuid//fail

used="$(df -P "$BACKUP_DIR" | awk 'NR==2 { gsub("%", "", $5); print $5 }')"
if [ -n "$HEALTHCHECK_PING_URL" ]; then
  if [ "$used" -gt 80 ]; then
    curl -fsS -m 10 --retry 3 "$HEALTHCHECK_PING_URL/fail" > /dev/null
  else
    curl -fsS -m 10 --retry 3 "$HEALTHCHECK_PING_URL" > /dev/null
  fi
fi
