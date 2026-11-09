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

## Google Drive (laporan akhir)

Laporan akhir from the Wisuda page go to Google Drive, into **Akademik/Laporan-Mahasiswa** in the Drive of one Google account (yours for now, SPI's later). The server keeps only each file's Drive id and name. It signs in to Google with a refresh token from a one-time sign-in; nobody has to stay logged in on the server.

Once, in the [Google Cloud console](https://console.cloud.google.com/), with any Google account:

1. Create a project, for example "SPI Akademik", and enable the **Google Drive API** under APIs & Services.
2. Set up the OAuth consent screen (Google Auth Platform): app name and support email; data access: add the scope `https://www.googleapis.com/auth/drive.file`; add yourself as a test user. Audience: **External** for a personal Gmail account. **Internal** only works when this Cloud project belongs to SPI's Google Workspace (made while signed in with an SPI Workspace account), and SPI's Workspace admin may also have to allow the app under Security → API controls.
3. For an External app, **publish it** (Audience → Publish app → In production). Left in Testing, Google expires the refresh token after 7 days. With only the `drive.file` scope Google asks for no review; if the sign-in page says "Google hasn't verified this app", choose Advanced and continue: it's your own app.
4. Credentials → Create credentials → OAuth client ID → application type **Desktop app**. Copy the client ID and secret.

Then, on your laptop (it needs a browser):

5. In `academic-api/.env`, set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and run `pnpm drive:auth`. Open the link it prints, sign in with **the Google account whose Drive should hold the laporan**, and allow access, with the Google Drive box ticked. The script makes the folder, uploads a test file and moves it to the trash, then prints the folder's link and `GOOGLE_REFRESH_TOKEN=...`. Don't put that token in your laptop's `.env`: with it, your dev API would upload into the real folder.
6. On the server, put `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_REFRESH_TOKEN` in `.env.prod` and release (or `docker compose -f compose.prod.yml --env-file .env.prod up -d api`). The token is a password: keep it out of chats and repos.
7. Share **Akademik/Laporan-Mahasiswa** with whoever should open laporan, as **Viewer**: every laporan is in it, and an Editor could delete them. The Wisuda page's "Buka di Drive" links work for them.

Keep in mind:

- Don't rename or move the folder, or its parent. The app finds it by its path, so after the next API restart it would make a new, empty **Akademik/Laporan-Mahasiswa** and upload there. A folder made by hand with the same name is ignored too, because the app can only see what it made.
- Drive holds the only copy of each laporan; the server backups don't include them. A replaced laporan goes to the Drive owner's trash, which Google empties after 30 days.
- The files count against that Google account's storage (15 GB on a free account). When it's full, uploads answer "Penyimpanan Google Drive penuh" and Sentry reports it.

Sign in again (step 5 and 6) when:

- switching to SPI's Google account (laporan already uploaded stay in the old Drive, and their links keep working for whoever has access);
- access was removed in that Google account's security settings (Third-party connections);
- uploads answer "Akses Google Drive perlu diatur ulang", and Sentry reports `Google Drive refused token: invalid_grant`. The API uses the sign-in at startup and every 6 hours, so a dead one shows up there within hours, and Google's six-month expiry for unused sign-ins never kicks in while the API runs.

## Email (Gmail)

When Admin Sistem adds an employee on the Pegawai page, the API can email the temporary password to the employee's own address. It sends from SPI's Gmail account through the Gmail API, using the same OAuth client as Google Drive but its own refresh token. That way SPI's Gmail can send even while the laporan Drive is on another account. The permission is `gmail.send` only: the server can send as that account, but it can't read, search or delete its mail. Until this is set up, the employee is still created and the admin sees "Pengiriman email belum diatur", then hands the password over in person.

Once, in the same Google Cloud project:

1. APIs & Services: enable the **Gmail API**.
2. OAuth consent screen, data access: add the scope `https://www.googleapis.com/auth/gmail.send`. Google counts it as sensitive, so the sign-in page says "Google hasn't verified this app". Choose Advanced and continue: it's your own app, and only one account (SPI's Gmail) ever signs in, so you don't need Google's review.
3. In Gmail, signed in as SPI, check the sender name (Settings → Accounts → Send mail as → edit info), for example "SPI Bali". Employees see that name.

Then, on your laptop:

4. Run `pnpm gmail:auth --to <your own email>`. Open the link, sign in with **SPI's Gmail account**, and allow access with the Gmail box ticked. The script sends a test email to the address you gave, then prints `GMAIL_REFRESH_TOKEN=...`. Keep it out of your laptop's `.env` too, or your dev API would email real people.
5. On the server, add `GMAIL_REFRESH_TOKEN` to `.env.prod` (next to `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`) and release. Like the Drive token, it's a password.

Run steps 4 and 5 again when:

- SPI's Gmail password is changed. Google cancels the server's Gmail access whenever the account password changes;
- access was removed under that account's Third-party connections;
- the admin sees "Email gagal dikirim" and Sentry reports `Gmail refused token: invalid_grant`. The API checks the sign-in at startup and every 6 hours, like Drive's.

A free Gmail account sends up to about 500 emails a day, far more than new employees need.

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

Anything saved after the backup was taken is lost. Laporan akhir live in Google Drive, not in the backup: a laporan replaced after the backup was taken is in the Drive owner's trash (for 30 days), and the restored database still points at it. Restore it from the Drive trash, or upload it again from the Wisuda page.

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
