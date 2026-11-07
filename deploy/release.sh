#!/usr/bin/env bash
# Runs on the server, from deploy.sh. Also the way to try the production stack locally.
# Usage: APP_VERSION=<version> deploy/release.sh
set -euo pipefail
cd "$(dirname "$0")"

dc() { docker compose -f compose.prod.yml --env-file .env.prod "$@"; }

dc build api
dc up -d --wait postgres
# A dump right before the migration, so a bad one can be rolled back
DEPLOY_DIR="$PWD" ./backup.sh
dc run --rm migrate
dc up -d
# The Caddyfile is mounted as a single file, and rsync replaces it, so Caddy only sees a new one after a restart
dc restart caddy
dc ps
