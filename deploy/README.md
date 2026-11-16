# Production deploy

Production runs on a Hostinger VPS that came with Coolify installed. Coolify builds from GitHub on every push to `main`, gets the HTTPS certificate, and runs the backups. Everything lives in one Coolify project as three resources:

| Resource | Coolify type | Built from | Reachable from |
|---|---|---|---|
| Database | PostgreSQL 18 | Coolify's image | the API only |
| API | Docker Compose, `compose.coolify.yml` | `academic-api`, `main` | the web container only (no domain) |
| Web | Dockerfile | `academic-web`, `main` | the domain |

A request goes from the browser to Coolify's proxy (HTTPS), then to the web container. That container's Caddy (`academic-web/Caddyfile`) adds the security headers, serves the web app at `/`, and passes `/api` to the API container over Coolify's Docker network. Nothing sets `TZ`, so the containers run in UTC.

Each API deploy runs three containers in order:

1. `backup` dumps the database to `pre-deploy-<stamp>.dump` in the stack's `predeploy-backups` volume and keeps 14 days of them.
2. `migrate` applies migrations as the database owner and sets up `academic_app`.
3. `api` starts the new API.

Coolify has no rolling updates for Docker Compose: it runs `docker compose up`, which stops the old API as the deploy begins. The site's `/api` answers 502 while the three steps run, a few seconds on a normal deploy. If step 1 or 2 fails, the API stays down until it's fixed (see [When an API deploy fails](#when-an-api-deploy-fails)). Checked on 2026-11-14 with a local copy of this stack.

Postgres has two login roles:

- `academic`, the owner, which is the user Coolify creates for the database. Migrations, the pre-deploy dump and restores use it. Its URL goes only to the `backup` and `migrate` containers. The running API never gets it.
- `academic_app`, the API's own role. It reads and writes rows, but it can't change tables, and it can only add to `audit_logs`, never change or delete them. `migrate` creates it and sets its password from `DATABASE_URL` on every deploy.

## First-time setup

### 1. Lock down the server and Coolify

Do these the day the VPS is ready, in this order.

1. Open `http://<vps-ip>:8000` and register right away. The first account to register becomes the admin, so whoever finds the page first gets the server.
2. Switch SSH to keys only. In hPanel → VPS → Settings → SSH keys, add your public key and check that `ssh root@<vps-ip>` works without a password. Then, on the server:

   ```bash
   printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin prohibit-password\n' > /etc/ssh/sshd_config.d/00-hardening.conf
   sshd -t && systemctl reload ssh
   ```

   Root keeps logging in with a key, because Coolify manages the server over SSH as root with its own key. Before closing your terminal, check in a new one that you can still log in.
3. Set up the firewall in hPanel → VPS → Security → Firewall. Allow in only TCP 22, 80 and 443, plus 8000, 6001 and 6002 for now. Use Hostinger's firewall rather than `ufw`: Docker publishes container ports past `ufw`, and Hostinger's firewall sits outside the server, where Docker can't reach it.
4. Give Coolify its own domain. Point an A record such as `coolify.<domain>` at the VPS. In Coolify → Settings → General, set the URL to `https://coolify.<domain>`. When the dashboard and its terminal work there, remove 8000, 6001 and 6002 from the firewall.
5. In Coolify → Notifications, set up email or Telegram, and turn on alerts for failed deployments, failed backups and stopped containers.
6. For backups off the server, add an S3-compatible bucket in Coolify → Storages, for example Cloudflare R2 or Backblaze B2. Keep the bucket private. The backups hold personal data and password hashes. Which provider to use, and whether to encrypt backups at rest, is the owner's call. Until it's set up, backups exist only on the VPS, and that's an open risk.

Ubuntu installs security updates on its own (`systemctl status unattended-upgrades` shows it's on). Coolify updates itself unless you turn that off in Settings.

### 2. Connect GitHub

In Coolify → Sources, add a GitHub App and install it on `spi-academic-api` and `spi-academic-web`. A push to `main` in either repo then deploys that repo's resource.

### 3. The database

New resource → PostgreSQL. Keep the default image (PostgreSQL 18). Set the username to `academic` and the initial database to `academic_prod`. Leave **Make it publicly available** off. Start it, then copy its **Postgres URL (internal)**: that's `DATABASE_OWNER_URL`.

Under **Backups**, add a schedule:

- Frequency `0 18 * * *`. Coolify reads it in the server's timezone, and with the default (UTC) that's 02:00 WITA.
- Turn on S3 with the storage from step 1.6.
- Keep 14 days, and set the alert for a missing backup to 1 day.

### 4. The API

New resource → your GitHub App → `spi-academic-api`, branch `main`, build pack **Docker Compose**, Docker Compose location `/compose.coolify.yml`.

- Leave every service without a domain.
- Under Advanced, turn on **Connect to predefined network**. That lets the API reach the database and lets the web container reach the API.
- Environment variables (Coolify lists the ones the compose file uses):

  | Variable | Value |
  |---|---|
  | `DATABASE_OWNER_URL` | the internal URL from step 3 |
  | `DATABASE_URL` | the same URL with `academic_app` and a new password instead of `academic` and the owner's. Use letters and digits only, because it sits inside a URL. |
  | `APP_ORIGIN` | `https://<domain>`, with no trailing slash |
  | `PROXY_SECRET` | a random value from `openssl rand -hex 32`. The web resource gets the same one. |
  | `SENTRY_DSN` | the API's Sentry DSN, or empty |
  | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` | see [Google Drive](#google-drive-laporan-akhir) |
  | `GMAIL_REFRESH_TOKEN` | see [Email](#email-gmail) |
  | `KASIR_URL`, `KASIR_API_KEY` | see [Kasir SPI](#kasir-spi-payment-figures) |

  The rest have working defaults. `APP_VERSION` comes from the deployed commit.
- Under **Persistent Storage**, open the `uploads` volume and add a backup schedule like the database's (`0 18 * * *`, S3, 14 days).
- Under Advanced, set **Images to keep** to 5.

Deploy. The log should show the backup, then `Migrations applied`, then a healthy `api`. Then find the API container's name in the server's terminal (Coolify → Servers → Terminal):

```bash
docker ps --format '{{.Names}}' | grep '^api-'
```

### 5. The web app

Point an A record for `<domain>` at the VPS first, so the certificate can be issued. If the DNS is on Cloudflare, leave the record **DNS only** (grey cloud). Behind Cloudflare's proxy, every visitor would reach the API as a Cloudflare address, and the per-address login limit would lump them together.

New resource → `spi-academic-web`, branch `main`, build pack **Dockerfile**, exposed port `80`, domain `https://<domain>`.

- `API_UPSTREAM`: the container name from step 4 plus `:3000`, for example `api-abc123:3000`.
- `PROXY_SECRET`: the same value as on the API. The API only takes the visitor's address from requests that carry it, so another container on the server can't fake one. The web container won't start without these two.
- `VITE_SENTRY_DSN`: the browser's Sentry DSN, marked as a build variable. Leave it out to keep Sentry off.
- Under Advanced, set **Images to keep** to 5.

Deploy, then open `https://<domain>/api/health`. It should answer `{"status":"ok","version":"<commit>"}`.

### 6. The first admin

Coolify → the API resource → Terminal → the `api` container:

```bash
node src/scripts/seed-admin.ts --email admin@example.com --name "Admin Sistem"
```

The temporary password is shown once.

Before go-live, run through [Restore](#restore) once on a copy, and write the result under [Last test](#last-test).

## Google Drive (laporan akhir)

Laporan akhir from the Wisuda page go to Google Drive, into **Akademik/Laporan-Mahasiswa** in the Drive of one Google account (yours for now, SPI's later). The server keeps only each file's Drive id and name. It signs in to Google with a refresh token from a one-time sign-in; nobody has to stay logged in on the server.

MoU documents from the Mitra page go to the same Drive, into **Akademik/MoU-Mitra**. The app makes that folder on the first MoU upload, and everything below applies to it too.

Once, in the [Google Cloud console](https://console.cloud.google.com/), with any Google account:

1. Create a project, for example "SPI Akademik", and enable the **Google Drive API** under APIs & Services.
2. Set up the OAuth consent screen (Google Auth Platform): app name and support email; data access: add the scope `https://www.googleapis.com/auth/drive.file`; add yourself as a test user. Audience: **External** for a personal Gmail account. **Internal** only works when this Cloud project belongs to SPI's Google Workspace (made while signed in with an SPI Workspace account), and SPI's Workspace admin may also have to allow the app under Security → API controls.
3. For an External app, **publish it** (Audience → Publish app → In production). Left in Testing, Google expires the refresh token after 7 days. With only the `drive.file` scope Google asks for no review; if the sign-in page says "Google hasn't verified this app", choose Advanced and continue: it's your own app.
4. Credentials → Create credentials → OAuth client ID → application type **Desktop app**. Copy the client ID and secret.

Then, on your laptop (it needs a browser):

5. In `academic-api/.env`, set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and run `pnpm drive:auth`. Open the link it prints, sign in with **the Google account whose Drive should hold the laporan**, and allow access, with the Google Drive box ticked. The script makes the folder, uploads a test file and moves it to the trash, then prints the folder's link and `GOOGLE_REFRESH_TOKEN=...`. Don't put that token in your laptop's `.env`: with it, your dev API would upload into the real folder.
6. In Coolify, set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_REFRESH_TOKEN` in the API resource's environment variables and redeploy it. The token is a password: keep it out of chats and repos.
7. Share **Akademik/Laporan-Mahasiswa** with whoever should open laporan, as **Viewer**: every laporan is in it, and an Editor could delete them. The Wisuda page's "Buka di Drive" links work for them. Share **Akademik/MoU-Mitra** the same way with whoever should read the MoUs.

Keep in mind:

- Don't rename or move the folder, or its parent. The app finds it by its path, so after the next API restart it would make a new, empty **Akademik/Laporan-Mahasiswa** and upload there. A folder made by hand with the same name is ignored too, because the app can only see what it made.
- Drive holds the only copy of each laporan; the server backups don't include them. A replaced laporan goes to the Drive owner's trash, which Google empties after 30 days.
- The files count against that Google account's storage (15 GB on a free account). When it's full, uploads answer "Penyimpanan Google Drive penuh" and Sentry reports it.

Sign in again (step 5 and 6) when:

- switching to SPI's Google account (laporan already uploaded stay in the old Drive, and their links keep working for whoever has access);
- access was removed in that Google account's security settings (Third-party connections);
- uploads answer "Akses Google Drive perlu diatur ulang", and Sentry reports `Google Drive refused token: invalid_grant`. The API uses the sign-in at startup and every 6 hours, so a dead one shows up there within hours, and Google's six-month expiry for unused sign-ins never kicks in while the API runs.

## Kasir SPI (payment figures)

Total bayar and Sudah bayar come from Kasir SPI, the separate PHP app on Hostinger. The API reads them through a read-only endpoint, `api_akademik.php`, every 15 minutes and before graduation decisions. Staff can't type them in akademik.

1. In kasir's repo, take `api_akademik.php` and `config_akademik.example.php`. Copy the example to `config_akademik.php` and fill in the database settings and a key made with `openssl rand -hex 32`. The endpoint accepts only a 64-character lowercase hex key. `config_akademik.php` stays out of git.
2. If hPanel lets you make a MySQL user with SELECT only on kasir's database, use that user in `config_akademik.php`. If it doesn't, use kasir's own login.
3. Upload `api_akademik.php` and `config_akademik.php` to kasir's web root through hPanel's File Manager.
4. Check it from your laptop, with the real key in place of `<key>`: `curl -H 'X-Api-Key: <key>' 'https://<kasir-domain>/api_akademik.php?nim=<a real NIM>'` should answer with that student, and the same call without the header should answer 401.
5. On the API resource in Coolify, set `KASIR_URL` to the full address of the file (HTTPS) and `KASIR_API_KEY` to the same key, then redeploy.

Until both are set the API doesn't sync, and the student page says the payment data can't be shown. Set them together: with only one, the API won't start, and its log names the one that's missing. A wrong key or a missing file reaches Sentry. Don't point a dev or practice copy at the real kasir: the first sync would clear every seeded student's figures. Use `pnpm kasir:fake`.

## Email (Gmail)

When Admin Sistem adds an employee on the Pegawai page, the API can email the temporary password to the employee's own address. It sends from SPI's Gmail account through the Gmail API, using the same OAuth client as Google Drive but its own refresh token. That way SPI's Gmail can send even while the laporan Drive is on another account. The permission is `gmail.send` only: the server can send as that account, but it can't read, search or delete its mail. Until this is set up, the employee is still created and the admin sees "Pengiriman email belum diatur", then hands the password over in person.

Once, in the same Google Cloud project:

1. APIs & Services: enable the **Gmail API**.
2. OAuth consent screen, data access: add the scope `https://www.googleapis.com/auth/gmail.send`. Google counts it as sensitive, so the sign-in page says "Google hasn't verified this app". Choose Advanced and continue: it's your own app, and only one account (SPI's Gmail) ever signs in, so you don't need Google's review.
3. In Gmail, signed in as SPI, check the sender name (Settings → Accounts → Send mail as → edit info), for example "SPI Bali". Employees see that name.

Then, on your laptop:

4. Run `pnpm gmail:auth --to <your own email>`. Open the link, sign in with **SPI's Gmail account**, and allow access with the Gmail box ticked. The script sends a test email to the address you gave, then prints `GMAIL_REFRESH_TOKEN=...`. Keep it out of your laptop's `.env` too, or your dev API would email real people.
5. In Coolify, add `GMAIL_REFRESH_TOKEN` to the API resource's environment variables, next to `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and redeploy it. Like the Drive token, it's a password.

Run steps 4 and 5 again when:

- SPI's Gmail password is changed. Google cancels the server's Gmail access whenever the account password changes;
- access was removed under that account's Third-party connections;
- the admin sees "Email gagal dikirim" and Sentry reports `Gmail refused token: invalid_grant`. The API checks the sign-in at startup and every 6 hours, like Drive's.

A free Gmail account sends up to about 500 emails a day, far more than new employees need.

## Releasing

1. Run `pnpm check` in each repo you changed. For the API that's the typecheck, the tests and `pnpm audit --prod --audit-level high`; for the web it's the tests, the build and the same audit.
2. Push `main`. GitHub Actions runs the same checks (see [CI and deploys](#ci-and-deploys)), and the repo's resource is deployed.

Keep in mind:

- When a change needs both repos (say the web reads a new API field), push the API first and wait for its deploy to finish, then push the web.
- The API restarts during its deploy, so expect a few seconds of errors. Release outside class hours.
- `https://<domain>/api/health` shows the deployed commit.
- Coolify only passes changed environment variables to the containers on the next deploy, so redeploy after changing one.
- To change `academic_app`'s password, change it in `DATABASE_URL` and redeploy the API. `migrate` sets the new one.

### CI and deploys

Each repo has `.github/workflows/ci.yml`. On every push and pull request it runs `pnpm check` (the API's tests get their own Postgres 18), the web's lint, and a build of the production image. Its result shows next to the commit on GitHub.

Until the two secrets below are set, Coolify deploys every push to `main` by itself, at the same time as the checks run, so a red check doesn't stop the deploy. To deploy only what passed, do steps 1 and 2 once, then steps 3 to 5 for each resource (API and web):

1. Coolify → Settings → Advanced → **API and MCP**: set **API access** to Enabled and save. It's off on a self-hosted Coolify.
2. Coolify → Keys & Tokens → API Tokens → **New token**. Under Permissions, tick **Deploy** and untick **read**, so the token can do nothing else. One token can serve both resources. It's a password: keep it out of chats and repos.
3. In the resource's **Webhooks** tab, copy the **Deploy webhook URL**. It looks like `https://coolify.<domain>/api/v1/deploy?uuid=...&force=false`.
4. In GitHub, in the resource's repo → Settings → Secrets and variables → Actions, add `COOLIFY_TOKEN` (the token) and `COOLIFY_WEBHOOK` (the URL).
5. In the resource's Advanced settings in Coolify, turn off **Auto Deploy**. Otherwise every push deploys twice. Then push a small change and check that the deploy starts once, after the checks.

From then on, the `deploy` job calls the webhook only after the checks pass. A push that fails them leaves production as it is. To deploy by hand anyway, press Deploy on the resource in Coolify.

The web's workflow can run on the laptop with [act](https://github.com/nektos/act): `act push -W .github/workflows/ci.yml -j check -P ubuntu-latest=catthehacker/ubuntu:act-latest --network bridge`. Leave out `--network bridge` and, on a Mac, the install fails on network errors. The API's job doesn't run this way on a Mac: its tests need Postgres on `localhost:5432`.

### When an API deploy fails

The deployment's log in Coolify names the step that failed.

- **`backup` failed:** usually `DATABASE_OWNER_URL` is wrong or the server's disk is full. Fix that, then press Redeploy.
- **`migrate` failed:** usually data that a new database rule refuses. Each release below lists a query that finds such rows before deploying. All pending migrations run in one transaction, so a failed one changes nothing. Either correct the rows in the database resource's Terminal (`psql` as `academic`) and press Redeploy, or `git revert` the release and push: the older code's migrations are already applied, so its deploy goes through.

## Rolling back

- Web: the resource's Rollback tab lists the last 5 images. Pick the one before the bad release. It takes seconds and builds nothing.
- API: `git revert` the bad commit and push `main`. That's a normal deploy: backup, migrate, then the API.

Neither one undoes the database. Migrations only run forward, so the older API runs on the newer schema. That works because migrations keep the previous release working (see `ARCHITECTURE.md`). If a migration damaged data, revert first, then restore the pre-deploy dump taken just before the bad release (see [Restore](#restore)). In that order, the restore's migrate step runs the reverted code's migrations, so the bad one isn't applied again. Anything saved after that dump is lost.

### The three statuses release

- Deploy the API first and wait for it to finish, then the web. The new web reads fields the older API doesn't send.
- Deploy it when no staff are working. The migration keeps the old `status` column following the new columns, but only one way: what the older release writes while it runs (between migrate and restart, or for as long as a rollback lasts) never reaches the new columns.
- After any rollback that is followed by rolling forward again, run this once. It is safe to run again. Without it, a laporan uploaded by the older release leaves a wisuda record on a student who is not Lulus, and "Tutup gelombang" fails on a database check.

```sql
UPDATE student_profiles p SET study_status = 'lulus',
  status_since = coalesce(p.status_since, (c.laporan_uploaded_at AT TIME ZONE 'Asia/Makassar')::date)
FROM graduation_candidates c WHERE c.student_profile_id = p.id AND p.study_status <> 'lulus';
```

- Then check by hand any student whose status the older release changed meanwhile. The statement does not copy those edits over.

### The flow fixes release

- Deploy the API first and wait for it to finish, then the web. The new web calls routes the older API doesn't have (Lanjut program, Batalkan keluar wisuda).
- Migration 0023 creates the `btree_gist` extension, so the database owner must be allowed to create extensions. The `academic` user Coolify makes for the database is a superuser, so there is nothing to set up. If the migrate container fails on `CREATE EXTENSION`, the owner is a different user: run `CREATE EXTENSION btree_gist;` once as a superuser, then redeploy.
- The rules that change for staff: a laporan is only taken from a Training student whose biaya kuliah is lunas, Training needs a tempat OJT and a dosen pembimbing, Cuti and Keluar need a reason, and a student who is Keluar can no longer log in.
- The Staf Keuangan role is gone: SPI has no such role in this system. An account that only had it can still log in but sees no menu, so give it another role or deactivate it on the Pengguna page. Staf Akademik enters Total bayar and Sudah dibayar. The role's name stays in the database type, unused, until a later release drops it.
- Migration 0024 adds a database check that a Wisuda student always has the wisuda fee ticked. If an existing row breaks it, the migrate container fails and the API stays down until they're corrected (see [When an API deploy fails](#when-an-api-deploy-fails)). Check first with `select count(*) from graduation_candidates where status in ('wisuda','sudah_diwisuda') and fee_paid_at is null`, and tick the fee on those rows.
- The student import template has two new columns, Alasan and Sejak. A sheet made from the old template is refused with "Kolom ... tidak ada", so staff download the template again.
- A dosen who still supervises Training students can't be deactivated or lose the dosen role. Give those students another pembimbing on the Magang page first.
- No data needs fixing. Students who are already Lulus stay Lulus, and Training students without a tempat OJT or pembimbing stay as they are until someone changes their status.

### The second audit release

- Deploy the API first and wait for it to finish, then the web. The new web checks an import with `?dryRun=1` first, which the older API ignores: it would import the file on the check itself.
- Migration 0026 adds a database rule that one NIK belongs to one person. If two students already share a NIK, the migrate container fails and the API stays down until they're corrected (see [When an API deploy fails](#when-an-api-deploy-fails)). Check first with `select nik from student_profiles where nik is not null group by nik having count(distinct user_id) > 1`, and correct those rows.
- The rules that change for staff: a gelombang can only be closed after its ceremony has taken place, so the Tanggal wisuda must be filled in first. Closing is final, but the name, date and place of a closed gelombang can still be corrected. A student who changes kelas leaves the old kelas's kelas kuliah of the running semester and joins the new one's. Every import shows what it found before anything is saved.
- The laporan akhir in Google Drive is now named with the program, for example "24FBS1001 - Ayu - D1 FBS - Laporan akhir.pdf". Files uploaded before keep their old name.
- One thing the screens can't correct: Program or Jurusan entered wrongly on a student who is already Lulus. The form locks both, and Batalkan lulus only works before the wisuda fee is ticked. After that it takes a change in the database by the developer, so check both before the laporan is uploaded.

### The third audit release

- Deploy the API first and wait for it to finish, then the web. The new web shows the number of students a later payment deadline takes in, which the older API doesn't send.
- Migration 0027 adds a database rule that a person has one record per program (jurusan and level), unless they left it (Keluar). If a person already has two such records, the migrate container fails and the API stays down until they're corrected (see [When an API deploy fails](#when-an-api-deploy-fails)). Check first with `select user_id, jurusan_id, level from student_profiles where study_status <> 'keluar' group by 1, 2, 3 having count(*) > 1`, and correct those rows.
- The rules that change for staff: Buat kelas kuliah needs an active semester, and so does moving a student who already has kelas kuliah to another kelas. Between semesters, activate the new semester first, then make its classes and move students. A semester can now be switched off (Nonaktifkan) on the Semester page.
- Admin Sistem no longer sees NIMs on wisuda rows of the audit log, the status filter and search of a Wisuda download, or the Wisuda filter of a Mahasiswa download.
- The Kelas and Kurikulum import templates say Program and Tahun masuk instead of Jenjang and Angkatan, as the Mahasiswa screens do. A sheet made from an old template is refused with "Kolom ... tidak ada", so staff download the template again.
- No data needs fixing.

### The walkthrough release

- Deploy the API first, then the web.
- A Sejak date after today, or before 2000, is now refused everywhere: the form, Ubah status massal, Mulai magang, the import and Status alumni. Staff record a status on the day it starts. Mulai magang now takes the day magang started.
- Older releases accepted such dates. Before deploying, list them read-only: `select nim, status_since, alumni_since from student_profiles where greatest(status_since, alumni_since) > (now() at time zone 'Asia/Makassar')::date or least(status_since, alumni_since) < '2000-01-01'`. After the deploy, correct each one on the student's record: Ubah status perkuliahan, or Ubah status alumni. The nightly data check reports them until then.
- The nightly data check no longer reports a kelas kuliah added by hand from another kelas (a retake). Wait for this release before setting up its scheduled task.

### The required Angkatan and No HP release

- Deploy the web first, then the API. The new web already asks for both fields and works with the older API. The older web on the new API would get a save without them refused.
- Migration 0031 makes the database refuse a student without an Angkatan or a No HP, and a No HP that isn't written as 08... or +62... with 8 to 13 digits after the 0 or +62. If an existing row breaks this, the migrate container fails and the API stays down until it's corrected (see [When an API deploy fails](#when-an-api-deploy-fails)). Check first, read-only. All three numbers must be 0:

```sql
select (select count(*) from student_profiles where angkatan is null) as tanpa_angkatan,
  (select count(*) from students s join users u on u.id = s.user_id where u.phone is null) as tanpa_no_hp,
  (select count(*) from users where phone !~ '^([+]62|0)[0-9]{8,13}$') as no_hp_salah_format;
```

  Before deploying, fill in what's missing on the student's record (Ubah data). A badly written No HP on a staff account is corrected on the Pegawai page.
- The rules that change for staff: Tambah mahasiswa, Ubah, the import and Lanjut program need an Angkatan, and all but Lanjut program a No HP. Neither can be emptied later. Kelas can still be left empty. The import template marks both columns Wajib; a sheet made from the old one still has the same columns, but a row missing either is refused.
- After a rollback the older release still lets staff leave both fields empty, and the database then refuses that save with a general error. Fill in both every time until the release is back.

## Backups

| What | When | Where | Kept |
|---|---|---|---|
| Database | daily, 02:00 WITA | VPS and S3 | 14 days |
| `uploads` volume (files saved through `saveUpload`; no feature does yet, so it stays empty) | daily, 02:00 WITA | VPS and S3 | 14 days |
| Pre-deploy dump | every API deploy, before migrating | VPS only, in the `predeploy-backups` volume | 14 days |

Coolify alerts on a failed backup, and on a day with no database backup.

Two things aren't in any backup:

- The laporan akhir and the MoU documents. They live in Google Drive. A replaced one goes to the Drive owner's trash, which Google empties after 30 days.
- Coolify's environment variables. Keep a copy of both resources' variables in a password manager. A new server needs the domain, the Google and Gmail tokens and the Sentry DSNs. The database passwords can be new ones.

## Monitoring

- UptimeRobot: an HTTP check on `https://<domain>/api/health` every 5 minutes. The route runs `select 1`, so it fails when the database is down.
- Coolify notifications: failed deployments, failed or missing backups, stopped containers (see setup step 1.5).
- Sentry: `SENTRY_DSN` on the API resource, `VITE_SENTRY_DSN` on the web resource.
- The nightly data check (below): a scheduled task that reports broken flow rules to Sentry and fails in Coolify.
- Logs: each resource's Logs tab in Coolify. For the API, that tab only goes back to the last deploy. The API also writes its log to daily files in the stack's `logs` volume, and those survive deploys. `info.<date>.<n>.log` has every line, and `error.<date>.<n>.log` has only the errors. Dates are UTC days. A file also rolls over at 20 MB, and the newest 14 of each kind are kept. To read them, open Coolify → Servers → Terminal:

  ```sh
  docker volume ls --format '{{.Name}}' | grep logs    # the volume's full name
  ls -l /var/lib/docker/volumes/<that volume>/_data
  tail -n 50 /var/lib/docker/volumes/<that volume>/_data/error.*.log
  ```

  The files hold user IDs, so they're left out of the backups on purpose. Don't add a backup schedule to this volume.

### Nightly data check

`src/scripts/check-data.ts` runs the mahasiswa flow's rules (`src/db/invariants.ts`, the same ones the random walk test checks after every step) read-only against the live database. A broken rule, for example a Training student with no pembimbing, goes to Sentry by rule name and count only (no student data), and the run fails. Each run's output in Coolify lists every rule as pass, broken or skipped, with up to three offending rows per broken rule. The rule about kelas kuliah is skipped while no semester is active.

Set it up once, in Coolify:

1. The API resource → **Scheduled Tasks** → **+ Add**.
2. **Name** `Pemeriksaan data`. **Command** `node --import ./src/instrument.ts src/scripts/check-data.ts`. **Container** `api`. **Frequency** `0 19 * * *`, which is 03:00 WITA if the server's timezone is the default UTC (Coolify reads the frequency in the server's timezone). Leave **Run in a shell** on and the timeout at 300 seconds.
3. Press **Execute Now** once. The run should show every rule as pass or skipped, under **Executions**. This also checks that the command finds the API's environment, since the docs don't say whether a task gets it. On data from before the flow fixes release, the first run may report Training students without a tempat OJT or pembimbing; give them both on their record, or change their status.
4. Coolify → Notifications → each channel you use → **Notification events**: turn on **Scheduled task failure**.

A broken rule means data the screens should never have produced. Read the run's output for the rows, find how they got that way in the audit log, and fix the cause before the data. Coolify sends at most one failure notification a day while failures continue. After 10 failed runs in a row it also disables the task, so the check stops: once the cause is fixed, check that the task is still on.


## Restore

Not yet tested on Coolify; see [Last test](#last-test). Anything saved after the backup was taken is lost.

1. Stop the API (the API resource → Stop), so nobody writes into a half-restored database.
2. Restore the database from one of these:
   - A nightly backup: the database resource → Import Backups. Pick the backup from S3, or upload a file, and import it so it replaces the existing tables.
   - A pre-deploy dump, in the server's terminal:

     ```bash
     docker volume ls --format '{{.Name}}' | grep predeploy-backups    # the volume's full name
     docker run --rm -v <that volume>:/backups:ro alpine:3.20 ls -l /backups
     docker run --rm --network coolify -v <that volume>:/backups:ro postgres:18-alpine \
       pg_restore --clean --if-exists -d '<DATABASE_OWNER_URL>' /backups/pre-deploy-<stamp>.dump
     ```

   Restoring replaces every table, sessions included, so people stay logged in.
3. If the uploads need restoring too, download the volume backup from S3 to the server, for example into `/root/restore`, then extract it into the volume:

   ```bash
   docker volume ls --format '{{.Name}}' | grep uploads
   docker run --rm -v <that volume>:/data -v /root/restore:/in alpine:3.20 tar xzf /in/<archive> -C /data
   ```

   Check the archive's format during the first restore test, and fix this command if Coolify's archive isn't a `.tar.gz`.
4. Redeploy the API. Start alone would skip `migrate`, which brings an older backup's schema up to date and applies `academic_app`'s permissions again before the API starts.

The restored database still points at the laporan akhir in Drive. One replaced after the backup was taken is in the Drive owner's trash for 30 days: restore it from there, or upload it again from the Wisuda page.

### Onto a new server

1. Get a new Hostinger VPS with Coolify, and do [First-time setup](#first-time-setup) steps 1 to 5 with the same domain. Point the domain's DNS at the new address, and Coolify gets a new certificate.
2. Add the S3 storage, then restore the database and the uploads from it as above.
3. Skip step 6 of the setup: the admin accounts come back with the database.

### Last test

Not yet done on Coolify. The restore was last tested on 2026-11-07 with the old setup (rsync and Caddy on a plain VPS), and it has changed since. On 2026-11-14 the pre-deploy dump command above was run on a local copy of this stack (a PostgreSQL 18 container and `compose.coolify.yml`): it put the database back as it was at the dump, and the API redeployed on it. Restoring a nightly backup through Coolify is still untested. Before go-live:

1. Make a second PostgreSQL resource and import the newest nightly backup into it. Compare row counts with the live database.
2. Restore a pre-deploy dump into it with the command above, pointed at the second resource's internal URL.
3. Extract the newest uploads archive into a scratch volume and spot-check a few files.
4. Delete the second resource, then write down here the date, the backup sizes and how long each step took.
