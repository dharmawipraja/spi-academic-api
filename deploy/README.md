# Production deploy

One VPS runs three containers with Docker Compose: `postgres`, `api` and `caddy`. Caddy is the only one that publishes ports (80 and 443). It serves the web app at `/` and proxies `/api` to the API. Nothing sets `TZ`, so everything runs in UTC.

All `docker compose` commands below run from `/srv/academic/api/deploy` on the server, with `-f compose.prod.yml --env-file .env.prod`.

## First-time setup

The first real deploy needs the VPS and domain from the Phase 0 checklist. It must happen before go-live 1.

1. Install Docker (with the Compose plugin) on the VPS, plus `rsync`. Add the deploy user to the `docker` group. Open ports 80 and 443, because Caddy needs them to get its certificates.
2. Create the folders: `sudo mkdir -p /srv/academic/api/deploy /srv/academic/backups` and give your deploy user ownership.
3. Point a DNS A record for the domain at the VPS.
4. Copy `.env.prod.example` to `/srv/academic/api/deploy/.env.prod` and fill it in. Use letters and digits only in `POSTGRES_PASSWORD`, because it is repeated inside `DATABASE_URL`.
5. From your laptop, run `deploy/deploy.sh user@host`. It syncs the API source, builds the web app, syncs `dist/` and runs `docker compose up -d --build` on the server. Migrations run when the API container starts.
6. Seed the first admin. The temporary password is shown once.

```bash
docker compose -f compose.prod.yml --env-file .env.prod exec api node src/scripts/seed-admin.ts --email admin@example.com --name "Admin Sistem"
```

To try the stack on your own machine first, set `SITE_DOMAIN=localhost`, `APP_ORIGIN=https://localhost` and `COOKIE_SECURE=true` in a local `deploy/.env.prod`, copy the web build to `deploy/web-dist`, and run the same `up -d --build`.

## Backups

`backup.sh` writes `db-<stamp>.dump` and `uploads-<stamp>.tar.gz` to `/srv/academic/backups` and deletes files older than 14 days. Add it to the deploy user's crontab:

```
0 18 * * * /srv/academic/api/deploy/backup.sh >> /srv/academic/backups/backup.log 2>&1
```

That is 02:00 WITA, because the server clock stays on UTC.

When it finishes, it pings `HEALTHCHECK_PING_URL`, or `HEALTHCHECK_PING_URL/fail` if the backup disk is more than 80% full. If the dump fails, the script stops before pinging, and Healthchecks.io alerts on the missing ping.

Copy the backups off the server before go-live. Where they go is the owner's call. Until that is set up, it is an open risk. Whether to encrypt backups at rest (for example with age) is decided together with that destination.

Backups hold personal data and password hashes, so the script creates the folder as 700 and the files as 600.

## Monitoring

- UptimeRobot: an HTTP check on `https://<domain>/api/health` every 5 minutes.
- Healthchecks.io: a check with a daily period and a 2-hour grace time. Put its ping URL in `HEALTHCHECK_PING_URL` in `.env.prod`.
- Sentry: put the API's DSN in `SENTRY_DSN` in `.env.prod`. For the browser, set `VITE_SENTRY_DSN` when building the web app.

Read the API logs with `docker compose -f compose.prod.yml --env-file .env.prod logs api`.

## Restore

Test this once before go-live.

Database, into a running stack (this replaces existing objects):

```bash
docker compose -f compose.prod.yml --env-file .env.prod exec -T postgres pg_restore -U academic -d academic_prod --clean --if-exists < /srv/academic/backups/db-<stamp>.dump
```

Uploads, into the volume:

```bash
docker run --rm -v academic_uploads:/data -v /srv/academic/backups:/in alpine:3.20 tar xzf /in/uploads-<stamp>.tar.gz -C /data
```
