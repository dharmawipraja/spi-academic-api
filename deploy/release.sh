#!/usr/bin/env bash
# Runs on the server, from deploy.sh. Also the way to try the production stack locally.
# Usage: deploy/release.sh <version>             build, back up, migrate, then switch to <version>
#        deploy/release.sh rollback [<version>]  switch back to a kept release; without one, list them
# A version's web build must already be in web-releases/<version>/ (deploy.sh puts it there).
set -euo pipefail
cd "$(dirname "$0")"

KEEP=5 # releases kept for rollback, counted by when they last went live

dc() { docker compose -f compose.prod.yml --env-file .env.prod "$@"; }

known() {
  [[ "$1" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]] && [ -d "web-releases/$1" ] || { echo "No release '$1' in web-releases/" >&2; exit 1; }
}

# Switches the web app and the API to a version that's already built, and migrated for
go_live() {
  mkdir -p web-dist # before Caddy first starts, or Docker creates it owned by root
  # No delete: tabs opened before the switch still load their old code-split chunks; prune old files now and then
  cp -R "web-releases/$1/." web-dist/
  docker tag "academic-api:$1" academic-api:current
  dc up -d --no-build
  touch "web-releases/$1"
}

if [ "${1:-}" = rollback ]; then
  if [ -z "${2:-}" ]; then
    echo "Live: $(dc exec -T api printenv APP_VERSION 2> /dev/null || echo 'API not running')"
    echo "Kept, most recently live first:"
    ls -t web-releases
    exit 0
  fi
  known "$2"
  docker image inspect "academic-api:$2" > /dev/null 2>&1 || { echo "The image academic-api:$2 is gone" >&2; exit 1; }
  # No backup or migration: the database stays as the newer release left it
  go_live "$2"
  echo "Rolled back to $2"
  exit 0
fi

version="${1:?usage: release.sh <version> | release.sh rollback [<version>]}"
known "$version"
RELEASE="$version" dc build api
dc up -d --wait postgres
# A dump right before the migration, so a bad one can be undone with a restore
DEPLOY_DIR="$PWD" ./backup.sh
RELEASE="$version" dc run --rm migrate
go_live "$version"
# The Caddyfile is mounted as a single file, and rsync replaces it, so Caddy only sees a new one after a restart
dc restart caddy

# Drop releases beyond KEEP, then image layers no tag points at any more (rebuilt versions)
ls -t web-releases | tail -n +$((KEEP + 1)) | while read -r old; do
  rm -rf "web-releases/$old"
  docker image rm "academic-api:$old" > /dev/null 2>&1 || true
done
docker image prune -f > /dev/null
dc ps
