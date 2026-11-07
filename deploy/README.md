# Production deploy

One VPS runs three containers with Docker Compose: `postgres`, `api` and `caddy`. Caddy is the only one that publishes ports (80 and 443). It serves the web app at `/` and proxies `/api` to the API. A fourth service, `migrate`, only runs during a release. Nothing sets `TZ`, so everything runs in UTC.

Postgres has two login roles:

- `academic`, the owner. Migrations, backups and restores use it. Its password lives in `.env.db`, which only the `postgres` container and the `migrate` step read.
- `academic_app`, the API's own role. It reads and writes rows, but it can't change tables, and it can only add to `audit_logs`, never change or delete them. The `migrate` step creates it and sets its password from `DATABASE_URL` in `.env.prod` on every release.

All `docker compose` commands below run from `/srv/academic/api/deploy` on the server, with `-f compose.prod.yml --env-file .env.prod`.

## First-time setup

The first real deploy needs the VPS and domain from the Phase 0 checklist. It must happen before go-live 1.

1. Start from a fresh Ubuntu VPS where you can log in as root with your SSH key (`ssh-copy-id root@<host>` if the provider gave you a password). Then run the setup script from your laptop:

   ```bash
   scp deploy/server-setup.sh root@<host>: && ssh root@<host> bash server-setup.sh
   ```

   It does the following:
   - creates the `deploy` user with root's SSH keys, in the `docker` group and with sudo;
   - turns off root logins and password logins over SSH;
   - turns on a firewall that lets in only ports 22, 80 and 443;
   - turns on automatic security updates, rebooting at 03:30 WITA when an update needs it;
   - installs Docker, the Compose plugin and `rsync`;
   - sets the clock to UTC;
   - creates `/srv/academic/api/deploy` and `/srv/academic/backups`, owned by `deploy`.

   Before closing your terminal, check that `ssh deploy@<host> docker ps` works in a new one. From now on you log in as `deploy`. The script is safe to run again with `sudo`.
2. Point a DNS A record for the domain at the VPS.
3. Create `.env.prod` and `.env.db` in `/srv/academic/api/deploy` from `.env.prod.example` and `.env.db.example` in this folder, for example with `scp deploy/.env.prod.example deploy@<host>:/srv/academic/api/deploy/.env.prod`, and fill both in. Use two different passwords, letters and digits only, because each one also sits inside a URL.
4. From your laptop, run `deploy/deploy.sh deploy@<host>`. See [Releasing](#releasing).
5. Seed the first admin. The temporary password is shown once.

```bash
docker compose -f compose.prod.yml --env-file .env.prod exec api node src/scripts/seed-admin.ts --email admin@example.com --name "Admin Sistem"
```

## Releasing

`deploy/deploy.sh user@host`, run from your laptop:

1. Stops if either repo has uncommitted changes, so what goes out is exactly a commit.
2. Runs `pnpm check` in both repos: typecheck, tests and `pnpm audit --prod --audit-level high` for the API; tests, build and the same audit for the web. The web check also builds `dist/`.
3. Syncs the API source to the server, and `dist/` to `deploy/web-releases/<version>/`. The version names both commits, e.g. `api-1f85454.web-bd67fa2`.
4. Runs `deploy/release.sh <version>` on the server, which:
   - builds the API image `academic-api:<version>`;
   - starts Postgres if it isn't running;
   - runs `backup.sh`, so there's a dump from just before the migration;
   - runs the `migrate` service with the new image, which applies migrations and sets up `academic_app`;
   - copies the web build into `web-dist/`, points `academic-api:current` at the new image and starts it;
   - restarts Caddy. The Caddyfile is mounted as a single file that rsync replaces, so Caddy only sees changes after a restart;
   - keeps the last 5 releases for rollback and deletes older ones.

The API restarts during the release, so expect a few seconds of errors. Release outside class hours.

`curl https://<domain>/api/health` shows the deployed version.

To change the API's database password, change it in `DATABASE_URL` in `.env.prod` and release again.

To try the stack on your own machine first:

1. Create `deploy/.env.prod` from `.env.prod.example` with `SITE_DOMAIN=localhost`, `APP_ORIGIN=https://localhost` and `COOKIE_SECURE=true`.
2. Create `deploy/.env.db` from `.env.db.example`.
3. Copy the web build to `deploy/web-releases/local`.
4. From `deploy/`, run `BACKUP_DIR=/tmp/academic-backups ./release.sh local`.
5. Afterwards, run `docker compose -f compose.prod.yml --env-file .env.prod down -v` to remove the stack and its volumes, then `docker image rm academic-api:local academic-api:current`.

## Rolling back

Every release keeps its API image (`academic-api:<version>`) and its web build (`web-releases/<version>/`). The last 5 stay; a release deletes older ones when it finishes. On the server, from `/srv/academic/api/deploy`:

```bash
./release.sh rollback                            # shows the live version and the kept ones
./release.sh rollback api-1f85454.web-bd67fa2    # switches back to that one
```

A rollback takes a few seconds. It doesn't build, back up or migrate anything. It doesn't undo two things:

- **The database.** Migrations only run forward, so the older API runs on the newer schema. That works because migrations keep the previous release working (see `ARCHITECTURE.md`). Going back further than one release is only safe if no migration in between dropped or renamed something the older one uses. If a migration damaged data, roll back first, then restore the backup taken just before the release (see [Restore](#restore)). In that order, the restore's migration step runs the older release's migrations, so the bad one isn't applied again. Anything saved after that backup is lost.
- **The deploy files.** `compose.prod.yml`, the `Caddyfile` and the scripts stay at the newer version. To undo a change there, check out the older commit and deploy it the normal way.

## Backups

`backup.sh` writes `db-<stamp>.dump` and `uploads-<stamp>.tar.gz` to `/srv/academic/backups` and deletes files older than 14 days. Every release runs it too, before migrating. Add it to the deploy user's crontab:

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

From `/srv/academic/api/deploy`, with the backup files in `/srv/academic/backups` (use a database dump and an uploads archive with the same stamp):

```bash
# 1. Stop the API, so nobody writes into a half-restored database
docker compose -f compose.prod.yml --env-file .env.prod stop api
# 2. The database. This replaces every table, including sessions, so people stay logged in.
docker compose -f compose.prod.yml --env-file .env.prod exec -T postgres pg_restore -U academic -d academic_prod --clean --if-exists < /srv/academic/backups/db-<stamp>.dump
# 3. The uploaded files
docker run --rm -v academic_uploads:/data -v /srv/academic/backups:/in alpine:3.20 tar xzf /in/uploads-<stamp>.tar.gz -C /data
# 4. Migrations: a backup from before the latest release has an older schema. This also re-applies academic_app's permissions.
docker compose -f compose.prod.yml --env-file .env.prod run --rm migrate
# 5. Start the API again
docker compose -f compose.prod.yml --env-file .env.prod start api
```

Anything saved after the backup was taken is lost.

### Onto a new server

When the old server is gone:

1. Set up the new one and deploy to it, as in [First-time setup](#first-time-setup) steps 1 to 4, with the same `SITE_DOMAIN`. Point the domain's DNS at the new address; Caddy gets a new certificate on its own.
2. Copy the newest database dump and uploads archive into `/srv/academic/backups`.
3. Restore them as above.
4. Add the backup cron line again (see [Backups](#backups)).

Backups don't include `.env.prod` or `.env.db`, so keep a copy of `.env.prod` somewhere off the server, such as a password manager. It holds the domain, the Sentry DSN and the Healthchecks.io URL. The passwords can be new ones, because the new server's database starts empty and the migration sets `academic_app`'s password from `.env.prod`.

### Last test

2026-11-07, on a fresh Ubuntu 24.04 machine, from a backup of 146 users, 140 students and 100 uploaded files (112 MB):

| Step | Time |
|---|---|
| `server-setup.sh` | 41 s |
| `deploy.sh`, including both repos' checks and the image build | 2 min 6 s |
| Copying the backups over (on a local network; downloading from off-site storage takes longer) | 1 s |
| Restore, steps 1 to 4 | 2 s (the first time, 6 s more to download the `alpine` image) |

Every table came back identical (row counts and content checksums), all 100 files were byte-identical, a session from the old server still worked, and so did a password changed before the backup. Test it again after changing `backup.sh`, the restore steps or the Postgres version.
