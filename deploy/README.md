# Production deploy

Production runs on a Hostinger VPS that came with Coolify installed. Coolify builds a release, a tagged commit on GitHub's `main`, when someone deploys it from GitHub Actions (pushing alone deploys nothing), gets the HTTPS certificate, and runs the backups. Everything lives in one Coolify project as three resources:

| Resource | Coolify type | Built from | Reachable from |
|---|---|---|---|
| Database | PostgreSQL 18 | Coolify's image | the API only |
| API | Docker Compose, `compose.coolify.yml` | `academic-api`, `main` | the web container only (no domain) |
| Web | Dockerfile | `academic-web`, `main` | the domain |

A request goes from the browser to Coolify's proxy (HTTPS), then to the web container. That container's Caddy (`academic-web/Caddyfile`) adds the security headers, serves the web app at `/`, and passes `/api` to the API container over Coolify's Docker network. Nothing sets `TZ`, so the containers run in UTC.

Each API deploy runs three containers in order:

1. `backup` dumps the database to `pre-deploy-<stamp>.dump` in the stack's `predeploy-backups` volume and keeps 14 days of them.
2. `migrate` applies migrations as the database owner and sets up `academic_app`.
3. `academic-api` starts the new API.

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
6. For backups off the server, add an S3-compatible bucket in Coolify → Storages. Production uses a private Backblaze B2 bucket, `spi-academic-backups`, with Backblaze-managed encryption at rest (SSE-B2) turned on. Keep any bucket private, because the backups hold personal data and password hashes.

Ubuntu installs security updates on its own (`systemctl status unattended-upgrades` shows it's on). Coolify updates itself unless you turn that off in Settings.

### 2. Connect GitHub

In Coolify → Sources, add a GitHub App and install it on `spi-academic-api` and `spi-academic-web`. Each resource below has **Auto Deploy** turned off, so a push to `main` doesn't deploy by itself (see [Releasing](#releasing)).

### 3. The database

New resource → PostgreSQL. Keep the default image (PostgreSQL 18). Set the username to `academic` and the initial database to `academic_prod`. Leave **Make it publicly available** off. Start it, then copy its **Postgres URL (internal)**: that's `DATABASE_OWNER_URL`.

Under **Backups**, add a schedule:

- Frequency `0 18 * * *`. Coolify reads it in the server's timezone, and with the default (UTC) that's 02:00 WITA.
- Turn on S3 with the storage from step 1.6.
- Keep 7 days, both on the server and in S3, and set the alert for a missing backup to 1 day.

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
- Under **Persistent Storage**, open the `uploads` volume and add a backup schedule like the database's (`0 18 * * *`, S3, 7 days).
- Under Advanced, set **Images to keep** to 5 and turn off **Auto Deploy**.

Deploy. The log should show the backup, then `Migrations applied`, then a healthy `academic-api`.

### 5. The web app

Point an A record for `<domain>` at the VPS first, so the certificate can be issued. If the DNS is on Cloudflare, leave the record **DNS only** (grey cloud). Behind Cloudflare's proxy, every visitor would reach the API as a Cloudflare address, and the per-address login limit would lump them together.

New resource → `spi-academic-web`, branch `main`, build pack **Dockerfile**, exposed port `80`, domain `https://<domain>`.

- `API_UPSTREAM`: `academic-api:3000`. On Coolify's network the API container answers to its compose service name, `academic-api`, which stays the same across deploys. Its full name (`academic-api-<uuid>-<deploy time>`) changes on every deploy, so don't use that. No other stack on this server may have a service with the same name, or requests would be split between the two.
- `PROXY_SECRET`: the same value as on the API. The API only takes the visitor's address from requests that carry it, so another container on the server can't fake one. The web container won't start without these two.
- `VITE_SENTRY_DSN`: the browser's Sentry DSN, marked as a build variable. Leave it out to keep Sentry off.
- `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT`: build variables too, for the source map upload. Without the upload, a browser error in Sentry points into minified code. The token is an organization token from Sentry → Settings → Auth Tokens; the org and project are their slugs in Sentry's addresses. Leave all three out to skip the upload. The maps are never served.
- Under Advanced → Build, set **Source commit availability** to **Available during build**, so the web's Sentry events carry the deployed commit as their release, like the API's. Without it the maps still upload, and the events have no release.
- Under Advanced, set **Images to keep** to 5 and turn off **Auto Deploy**.

Deploy, then open `https://<domain>/api/health`. It should answer `{"status":"ok","version":"<commit>"}`.

### 6. The first admin

Coolify → the API resource → Terminal → the `academic-api` container:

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
7. Don't share **Akademik/Laporan-Mahasiswa** or **Akademik/MoU-Mitra** with anyone. People get the laporan, tugas akhir and MoU from the app's Unduh buttons, which fetch the file with the app's own Drive sign-in, and no page shows a Drive link. Someone the folder is shared with can browse every file in it, and an Editor could delete them. If the folders were shared before, take that sharing off in Drive.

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

A release is a commit on `main` with a version tag such as `v1.4.0`, and each repo counts its own. Auto Deploy is off on both resources, so a push to `main` deploys nothing. In each repo you changed:

1. Run `pnpm check`. For the API that's the typecheck, the tests and `pnpm audit --prod --audit-level high`; for the web it's the tests, the build and the same audit.
2. Push `main`.
3. On GitHub, in the repo → Actions → **Release** → **Run workflow**: leave the branch on `main`, pick how the version goes up, and run it.
   - **patch** for fixes only, **minor** for new features or screens, **major** for a release that needs manual steps (a release section below).
   - The first release has no tag to count from: pick **major** to start at `v1.0.0`.

   It looks up the checks that ran when you pushed main's latest commit, and waits if they're still running. If they failed, it stops: fix it and push, or press **Re-run failed jobs** on that run, then release again. Only if they passed does it tag that commit with the next version and write a GitHub Release listing the commits since the last one, grouped into features (`feat:`), fixes (`fix:`) and the rest. With **deploy** ticked, as it is by default, it then deploys the release (see [CI and deploys](#ci-and-deploys)).
4. The run waits for Coolify, then asks the site itself, so a green run means the release is deployed and answering. For the API, the run has checked that `https://<domain>/api/health` shows the release's commit. A red run says what went wrong, and the resource's Deployments tab in Coolify has the deploy's log.

To deploy a release later, or an older one: Actions → **Deploy** → **Run workflow**, leave the branch on `main`, and type the tag. The repo's Releases page lists them. The tag picks what Coolify builds. The branch picks which version of the Deploy workflow runs, so keep it on `main` even for an old tag. Deploy doesn't run the checks again: it only takes tags that Release made, after they passed.

Every deploy pins the resource in Coolify to the release's commit. From then on, Coolify's **Deploy** and **Redeploy** buttons rebuild that release, not main's latest commit. Use them to build it again after changing an environment variable, after fixing a failed `backup` or `migrate`, or after a restore. To ship new commits, release them.

Keep in mind:

- A release ships everything pushed to `main` since the last release, so check what that is first: `git log <last tag>..origin/main`.
- When a change needs both repos (say the web reads a new API field), release the API first and wait for its run to go green (step 4), then release the web. A release section below may give a different order.
- The API restarts during its deploy, so expect a few seconds of errors. Release outside class hours.
- `https://<domain>/api/health` shows the deployed commit.
- Coolify only passes changed environment variables to the containers on the next deploy, so redeploy after changing one.
- To change `academic_app`'s password, change it in `DATABASE_URL` and redeploy the API. `migrate` sets the new one.

### Release: nilai by three dosen (the API release after v1.4.3)

From this release, three dosen grade the ujian laporan magang and the D3 tugas akhir (table `exam_grades`). The old single nilai columns are no longer read or written. Nothing is copied from them, so they must be empty on production before you deploy.

1. Before you release, open the database resource's Terminal in Coolify, start `psql -U academic academic_prod` and paste these two queries. They are the data check's new rule "an old single nilai column (magang_score, tugas_akhir_score, examiner_id, tugas_akhir.score) filled in", which the running release's `check-data` doesn't have yet:

   ```sql
   select count(*) from magang where magang_score is not null or tugas_akhir_score is not null or examiner_id is not null;
   select count(*) from tugas_akhir where examiner_id is not null or score is not null;
   ```

   Both counts must be 0. If either isn't, stop and ask the owner before you deploy.
2. Release the API, then the web.
3. The old columns went in two steps, because v1.6.7 still selects them in full rows. v1.6.8 took them out of `schema.ts` and removed the nightly data check's rule about them. The release after v1.6.9 drops all 11 in migration 0035. A drop can't be undone, so run this first in the database resource's Terminal in Coolify, at the `#` prompt (it starts `psql` itself):

   ```bash
   psql -U academic academic_prod -c "select (select count(*) from magang where num_nonnulls(magang_score, magang_scored_by_id, magang_scored_at, examiner_id, tugas_akhir_score, tugas_akhir_scored_by_id, tugas_akhir_scored_at) > 0) as magang, (select count(*) from tugas_akhir where num_nonnulls(examiner_id, score, scored_by_id, scored_at) > 0) as tugas_akhir;"
   ```

   Both must be 0 (they were on 2026-12-24). If either isn't, don't release. The migration checks the same and changes nothing when it finds a value, but `migrate` then fails and the API stays down (see [When an API deploy fails](#when-an-api-deploy-fails)). After this release, roll back to v1.6.8 at the earliest: older releases need the columns.

After a rollback to v1.4.3 (only possible before migration 0035):

- Its nightly data check reports every Lulus made under the new rules ("…lacks a passed nilai magang…"), because it still reads the old columns. The report blocks nothing.
- Its Urungkan unggah laporan and Urungkan kembali look only at the old columns, so they go through while dosen have entered nilai. The nilai stay in `exam_grades` on a magang with no laporan, and nothing is deleted.
- Its Luluskan and the dosen Nilai page read the old columns, so nilai entered since are invisible there and Luluskan skips with `NILAI_BELUM_ADA`.
- Its Urungkan mulai, Urungkan unggah tugas akhir, Program edit to D1 or D2 and Urungkan lanjut program fail with a server error wherever graders exist, because `exam_grades` restricts deleting the magang or tugas akhir.
- Its Ganti pembimbing doesn't clear the pembimbing's parts, so they stay under the new dosen.

### Release: audit fixes of 2026-12-08

- Migration 0026 adds `student_profiles.certificate_label` (nullable). The release before ignores it, so a rollback is safe.
- The session cookie is renamed to `__Host-sid`, so everyone signs in again once after the deploy. Tell the staff before.
- Only Admin Sistem sees Pengaturan dokumen now. Tell Staf Akademik to ask Admin Sistem for any change there.
- Deploy the API first, then the web: the web reads `lastCertificate` and calls Tarik kembali nomor.

### Release: audit fixes of 2026-12-09

- No migration.
- Deploy the API first, then the web: the web calls `POST /api/terms/{id}/reopen` (Buka lagi) and sends `before` with nilai saves. An older web still works with the new API (`before` is optional).
- Admin Sistem now sees Semester in the menu, only to use Buka lagi on a semester closed too early. Tell Admin Sistem.
- Koreksi kehadiran now also turns an automatic "belum bayar biaya wisuda" Tidak ikut into Hadir, once the fee is ticked in the open gelombang.
- An open gelombang's ceremony can be moved to a later day after its planned time has passed (a postponement).
- A closed semester now judges a continued (Lanjut program) seat by the later program's status and kelas on the semester's end date (or the day of Tutup, when that came first). Closed classes may show such a student again where a later Cuti, magang or kelas move had hidden them.

### Release: review fixes of 2026-12-10

- No migration.
- Deploy the API first, then the web. The new web sends `before` with magang and tugas akhir nilai, and the old API refuses that with 422. An older web still works with the new API.
- Changing the dosen pembimbing of a finished magang (Perbaiki) is now refused while the Pembimbing's nilai is filled. Tell Staf Akademik to empty that nilai first.
- Buka lagi now dates a class row it marks for a status change to the day the student left In house, not the day of the reopen. A row an earlier Buka lagi marked keeps its date.
- A log line "uploaded laporan kept: the save may have committed" (or tugas akhir, MoU) means the database lost its connection mid-save. Look up the logged Drive id in the database: if no row has it, trash the file in Drive by hand.
- Urungkan lulus and Urungkan unggah laporan are now refused once a transkrip download has given the student a No Sertifikat. Admin Sistem has to take the number back first with Tarik kembali nomor, which only works on the latest number given. Tell Staf Akademik and Admin Sistem.
- Before this release, an Urungkan after a download went through and left the number on a student who is no longer Lulus. The nightly data check now has a rule for that, "a No Sertifikat on an entry that is not Lulus". Before you release, run its query in `psql -U academic academic_prod` (see the nilai release above for how):

  ```sql
  select s.nim, p.certificate_number, cp.status from student_profiles p join current_periods cp on cp.student_profile_id = p.id
  join students s on s.id = p.student_id where p.certificate_number is not null and cp.status <> 'lulus';
  ```

  No rows is what you want. Any row is a student who got a number and was then undone. Ask the owner what to do with each before you release, or the first nightly check after it fails.

### Release: Lunas, dikonfirmasi keuangan (SAK-111)

- Migration `0029_daily_scarlet_spider` adds `lunas_confirmed_at` and `lunas_confirmed_by` to `student_profiles`, both empty, and recreates the `wisuda_status` view with the same columns. The previous release still works on it: it never writes the new columns, and the view reads an empty tick as not lunas, as before.
- Deploy the API first, then the web. The web's tick on the student page calls `PUT /api/students/{id}/lunas-confirmed`.
- While kasir has no Total bayar for a student, Staf Akademik can tick Lunas, dikonfirmasi keuangan on the student page after keuangan confirms the payment. Luluskan, the wisuda word and Koreksi kehadiran then count the student as lunas. Once kasir sends a Total bayar, kasir decides again. Tell Staf Akademik, and agree with keuangan how they confirm a payment.

### CI and deploys

Each repo has three workflows in `.github/workflows`:

- `ci.yml` runs `pnpm check` (in the API as two jobs side by side, `pnpm check:except-oracles` and `pnpm test:oracles`, each with its own Postgres 18), the web's lint, actionlint on the workflow files, and a build of the production image, on every push and pull request. Its result shows next to the commit on GitHub. It never deploys.
- `release.yml` tags main's latest commit and writes the GitHub Release, once `ci.yml` has passed on that commit. It uses the push's result, so the same checks don't run twice, and runs `ci.yml` itself only when the commit has no such run. It always runs the dependency audit again, since a new advisory can come out after the push. With **deploy** ticked, it then runs `deploy.yml` in the same run. A tag created by GitHub Actions doesn't start other workflows, so the deploy can't be a separate workflow that waits for new tags.
- `deploy.yml` looks up the tag's commit and refuses a tag that `release.yml` didn't make (a tag pushed by hand may never have passed the checks). It sets that commit as the resource's commit through Coolify's API (`git_commit_sha`), asks Coolify to deploy, and waits until the deploy ends. It fails if Coolify builds any other commit. Then it asks the site, for up to a minute: after an API deploy, `/api/health` must answer with the release's commit; after a web deploy, the home page and `/api/health` must answer. Last, with `SENTRY_AUTH_TOKEN` set, it tells Sentry the release is live in production and gives the release its commit. Sentry then marks the deploy on its charts and lists the commits since the previous release, for suspect commits. If Sentry refuses, the run only warns: the deploy already worked.

The deploy needs a recent Coolify, a token and four settings in each repo. Until they're set, a deploy fails before it reaches Coolify. Set them up once:

1. Check that Coolify is v4.2.0 or newer (the version shows in its dashboard). Older versions ignore the commit set through the API and build main's latest commit. Deploy notices and fails, but by then Coolify is deploying that commit.
2. Coolify → Settings → Advanced → **API and MCP**: set **API access** to Enabled and save. It's off on a self-hosted Coolify.
3. Coolify → Keys & Tokens → API Tokens → **New token**. Under Permissions, tick **read**, **write** and **deploy**: `write` sets the resource's commit, `deploy` starts the deploy, and `read` lets the run follow it to the end. One token can serve both resources. It's a password, and `write` lets it change any resource's settings, so keep it out of chats and repos.
4. In each repo on GitHub → Settings → Secrets and variables → Actions, add the secret `COOLIFY_TOKEN` (the token). Under Variables, add `COOLIFY_URL` (Coolify's address, such as `https://coolify.<domain>`), `COOLIFY_APP_UUID` (that repo's resource: the last part of its address in Coolify, or the `uuid=` in its Deploy webhook URL) and `SITE_URL` (the site's address, `https://<domain>`, the same in both repos).
5. Optional, in each repo too: the secret `SENTRY_AUTH_TOKEN`, an organization token from Sentry → Settings → Auth Tokens. The one the web's source map upload uses will do. Without it a deploy still works, and Sentry doesn't hear about it.

Then release the web once ([Releasing](#releasing)). Check that its Deployments tab in Coolify shows exactly one new deploy, of the release's commit, before the API's first release.

Keep **Auto Deploy** off on both resources (Advanced settings in Coolify). With it on, every push to `main` deploys straight away, while the checks are still running, so a push that fails them still ships.

The web's workflow can run on the laptop with [act](https://github.com/nektos/act): `act push -W .github/workflows/ci.yml -j check -P ubuntu-latest=catthehacker/ubuntu:act-latest --network bridge`. Leave out `--network bridge` and, on a Mac, the install fails on network errors. The API's job doesn't run this way on a Mac: its tests need Postgres on `localhost:5432`.

### When an API deploy fails

The deployment's log in Coolify names the step that failed.

- **`backup` failed:** usually `DATABASE_OWNER_URL` is wrong or the server's disk is full. Fix that, then press Redeploy.
- **`migrate` failed:** usually data that a new database rule refuses. A release's section above lists a query that finds such rows before deploying, when it needs one. All pending migrations run in one transaction, so a failed one changes nothing. Either correct the rows in the database resource's Terminal (`psql` as `academic`) and press Redeploy, or deploy the previous release's tag (see [Releasing](#releasing)): its migrations are already applied, so its deploy goes through.

## Rolling back

Deploy the previous release's tag (see [Releasing](#releasing)). Coolify skips the build when it still has that release's image (it keeps the last 5). For the API it's a normal deploy: backup, migrate, then the API. Before releasing again, `git revert` the bad commit on `main`, or the next release ships it again.

Rolling back doesn't undo the database. Migrations only run forward, so the older API runs on the newer schema. That works because migrations keep the previous release working (see `ARCHITECTURE.md`), and only the previous one: rolling the API back further than one release is untested. The web can go back to any release. If a migration damaged data, roll back first, then restore the pre-deploy dump taken just before the bad release (see [Restore](#restore)). In that order, the restore's migrate step runs the older release's migrations, so the bad one isn't applied again. Anything saved after that dump is lost.

## First deploy

This is the only deploy that has no older release to stay compatible with: there is no production data yet. All the earlier migrations were squashed into one baseline, `0000_baseline.sql`, which only builds an empty database. It empties and rewrites nothing, so there is no query to run first. The trial database on the VPS still holds the old migration history, so wipe it and recreate `academic_prod` (empty) before this deploy.

- Deploy the API first and wait for it to finish, then the web. The web calls routes the API only has from this release.
- The `migrate` container builds the whole database. If it fails, the API stays down: read the log, see [When an API deploy fails](#when-an-api-deploy-fails). Once something is in production, every migration must keep the previous release working (see `ARCHITECTURE.md`), and a release that needs steps gets its own section here.
- After the deploy, set up the [nightly data check](#nightly-data-check) and press **Execute Now** once: every rule should show pass or skipped.
- Staf Akademik download the student import template again. It has the columns Mulai magang and Kembali dari tempat magang, and a sheet made from an older template is refused with "Kolom ... tidak ada". A Mulai magang or Sejak left empty in the import is stored as unknown, and the import is the only way a date can be unknown: everything staff enter in the screens has a date.
- What staff will find: the Magang lists (Belum magang, Sedang magang, Menunggu laporan, Menunggu lunas), the laporan akhir that makes a student Lulus once biaya kuliah is lunas (or Luluskan after it), a dated status history on every program entry with its own Urungkan, one open gelombang at a time with attendance recorded when it closes, and Mitra names that can't repeat.

## Backups

| What | When | Where | Kept |
|---|---|---|---|
| Database | daily, 02:00 WITA | VPS and Backblaze B2 | 7 days |
| `uploads` volume (files saved through `saveUpload`; no feature does yet, so it stays empty) | daily, 02:00 WITA | VPS and Backblaze B2 | 7 days |
| Pre-deploy dump | every API deploy, before migrating | VPS only, in the `predeploy-backups` volume | 14 days |

Coolify alerts on Telegram when a backup fails, and when a day passes without a database or uploads backup.

Two things aren't in any backup:

- The laporan akhir and the MoU documents. They live in Google Drive. A replaced one goes to the Drive owner's trash, which Google empties after 30 days.
- Coolify's environment variables. Keep a copy of both resources' variables in a password manager. A new server needs the domain, the Google and Gmail tokens and the Sentry DSNs. The database passwords can be new ones.

## Monitoring

- UptimeRobot: an HTTP check on `https://<domain>/api/health` every 5 minutes. The route runs `select 1`, so it fails when the database is down.
- Coolify notifications, sent to Telegram: failed deployments, failed or missing backups, stopped containers (see setup step 1.5).
- Sentry: `SENTRY_DSN` on the API resource, `VITE_SENTRY_DSN` and the source map upload's variables on the web resource (setup step 5). Each event carries the deployed commit as its release. The API also sends a trace of every request except the health check, and of every background job run (Traces). A trace shows the middleware, each database query and each call to Google or kasir, with their times. The API's log lines from info up go to Logs, joined to their trace. Every error line is also an issue.
- The nightly data check (below): a scheduled task that reports broken flow rules to Sentry and fails in Coolify. Sentry Crons also opens an issue when a night's run doesn't check in.
- Logs: each resource's Logs tab in Coolify. For the API, that tab only goes back to the last deploy. The API also writes its log to daily files in the stack's `logs` volume, and those survive deploys. `info.<date>.<n>.log` has every line, and `error.<date>.<n>.log` has only the errors. Dates are UTC days. A file also rolls over at 20 MB, and the newest 14 of each kind are kept. To read them, open Coolify → Servers → Terminal:

  ```sh
  docker volume ls --format '{{.Name}}' | grep logs    # the volume's full name
  ls -l /var/lib/docker/volumes/<that volume>/_data
  tail -n 50 /var/lib/docker/volumes/<that volume>/_data/error.*.log
  ```

  The files hold user IDs, so they're left out of the backups on purpose. Don't add a backup schedule to this volume.

### Debugging a failed request

The API gives every request an id. The id is on every log line the request writes, on its Sentry trace and errors, and in the answer's `X-Request-Id` header. When the server fails, the screen shows the id's first 8 characters as a code: "Terjadi kesalahan pada server (kode 3f2a9c1b)" in a message, or "sebutkan halaman yang Anda buka serta kode 3f2a9c1b" on the error page.

1. Get the code, the page and the time from whoever saw it. A refusal (Data tidak valid, a rule that says no) shows no code, because its message already says what went wrong. To find a request with no code, see step 5.
2. In Sentry → Issues, search `requestId:3f2a9c1b*`. "Terjadi kesalahan pada server" has two issues with that tag:
   - The API's issue, `unhandled error`, has the stack.
   - The browser's issue has the endpoint (`GET /api/students/:id`), the session replay of the last minute before the error, and the API requests before it as breadcrumbs, each with its `request_id`.

   A message that says what went wrong, such as "Google Drive tidak bisa dihubungi", has no browser issue. Its cause is in the request's log lines (step 3 or 4), and it has an API issue only when someone has to act, such as a Google sign-in to set up again.
3. Open the API issue's trace. It shows the whole request: the middleware, every SQL query (with placeholders, never the values), each call to Google Drive, Gmail or kasir with its time, and the request's log lines from start to end, including the access line with its status and error code. In Traces you can also search `request_id:<the full id>`.
4. Sentry keeps only a limited history, and the API may run without Sentry. On the server, search the log files for the code. Open Coolify → Servers → Terminal and run:

   ```sh
   grep -h '"requestId":"3f2a9c1b' /var/lib/docker/volumes/<the logs volume>/_data/info.*.log
   ```

   You get every line of the request: the access line (route, status, `code`, `ms`, `userId`), each `external call`, and any warning or error with its `step`. The Coolify Logs tab has the same lines back to the last deploy.
5. With no code, search by user and time. A user's id is in the access lines of their requests (`"userId":"…"`). Look for a `status` of 400 or above near the time they gave. The audit log shows what the user did that succeeded. A failed request writes no audit row.
6. A background job has no request. Search Sentry for `job:kasir-sync`, or the files for `"job":"kasir-sync"`. The other jobs are `sessions-cleanup`, `drive-check`, `gmail-check` and `check-data`. Each run ends with a `job done` or `job failed` line, and its `runId` collects that run's lines.

The logs never hold request bodies, query strings, passwords, tokens or the NIM a kasir lookup asks for. That is on purpose (ARCHITECTURE.md §7.1), so don't add them to find a bug. Reproduce it locally instead, where `pnpm dev` prints the same lines readably.

### Nightly data check

`src/scripts/check-data.ts` runs the mahasiswa flow's rules (`src/db/invariants.ts`, the same ones the random walk test checks after every step) read-only against the live database. A broken rule, for example a Training student with no pembimbing, goes to Sentry by rule name and count only (no student data), and the run fails. Each run's output in Coolify lists every rule as pass, broken or skipped, with up to three offending rows per broken rule. The rule about kelas kuliah is skipped while no semester is active.

Set it up once, in Coolify:

1. The API resource → **Scheduled Tasks** → **+ Add**.
2. **Name** `Pemeriksaan data`. **Command** `node --import ./src/instrument.ts src/scripts/check-data.ts`. **Container** `academic-api`. **Frequency** `0 19 * * *`, which is 03:00 WITA if the server's timezone is the default UTC (Coolify reads the frequency in the server's timezone). Leave **Run in a shell** on and the timeout at 300 seconds.
3. Press **Execute Now** once. The run should show every rule as pass or skipped, under **Executions**. This also checks that the command finds the API's environment, since the docs don't say whether a task gets it.
4. Coolify → Notifications → each channel you use → **Notification events**: turn on **Scheduled task failure**.
5. With `SENTRY_DSN` set, the first run creates the `pemeriksaan-data` monitor under Sentry → Crons. After that, Sentry opens an issue when no run has checked in by 30 minutes past 19:00 UTC, or when a run throws, for example on a database it can't reach. Coolify can't report a task that never started. The schedule is written in `check-data.ts`: if you change the task's frequency, or the server isn't on UTC, change it there too, or Sentry reports a missed run every night.

A broken rule means data the screens should never have produced. Read the run's output for the rows, find how they got that way in the audit log, and fix the cause before the data. Coolify sends at most one failure notification a day while failures continue. After 10 failed runs in a row it also disables the task, so the check stops: once the cause is fixed, check that the task is still on.


## Restore

Tested on Coolify on 2026-12-11 and 2026-12-25, and the restore over the live database on 2026-12-13 on a copy; see [Last test](#last-test). Anything saved after the backup was taken is lost.

1. Stop the API (the API resource → Stop), so nobody writes into a half-restored database.
2. Restore the backup into a new database, `academic_restore`, then swap the names. Don't restore over `academic_prod` itself. `pg_restore --clean` drops only what the backup holds, so a table a later release added stays behind. Its foreign keys stop the older tables from being dropped, the database ends up holding rows from two dates, and the next deploy's `migrate` fails on a table that already exists (SAK-99). A new database starts empty, and if anything in the restore fails, nothing is kept and `academic_prod` is untouched.

   In the commands, `<owner URL>` is `DATABASE_OWNER_URL` without the database name at its end, that is everything before `/academic_prod`. Find the backup file first:
   - A pre-deploy dump is in the `predeploy-backups` volume:

     ```bash
     docker volume ls --format '{{.Name}}' | grep predeploy-backups    # the volume's full name
     docker run --rm -v <that volume>:/backups:ro alpine:3.20 ls -l /backups
     ```

   - A nightly backup is on the server for 7 days, in `/data/coolify/backups/databases/spi-team-0/postgresql-database-<uuid>/` (the live resource's Backups page shows the path). Use that folder in place of `<that volume>` below and its `pg-dump-academic_prod-<epoch>-<id>.dmp` in place of the dump's name. If `pg_restore` says the file isn't a valid archive, it is plain SQL: run `docker run --rm --network coolify -v <that folder>:/backups:ro postgres:18-alpine psql '<owner URL>/academic_restore' --single-transaction -v ON_ERROR_STOP=1 -f /backups/<file>` instead.

   Then restore into the new database:

   ```bash
   docker run --rm --network coolify postgres:18-alpine psql '<owner URL>/postgres' -c 'create database academic_restore'
   docker run --rm --network coolify -v <that volume>:/backups:ro postgres:18-alpine \
     pg_restore --single-transaction --exit-on-error -d '<owner URL>/academic_restore' /backups/pre-deploy-<stamp>.dump
   ```

   If `pg_restore` stops with an error, it has written nothing: drop `academic_restore` (`docker run --rm --network coolify postgres:18-alpine psql '<owner URL>/postgres' -c 'drop database academic_restore'`) and read the error before trying again. Otherwise swap the names. The first line ends any session still open on `academic_prod`, which the rename needs. `-1` runs the three lines as one transaction, so if one fails, both names stay as they were:

   ```bash
   docker run --rm --network coolify postgres:18-alpine psql '<owner URL>/postgres' -1 -v ON_ERROR_STOP=1 \
     -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = 'academic_prod' and pid <> pg_backend_pid()" \
     -c 'alter database academic_prod rename to academic_prod_old' \
     -c 'alter database academic_restore rename to academic_prod'
   ```

   Restoring replaces every table, sessions included, so people logged in when the backup was taken stay logged in. `academic_prod_old` keeps the database as it was before the restore. Once the API works again after step 4, drop it the same day: `docker run --rm --network coolify postgres:18-alpine psql '<owner URL>/postgres' -c 'drop database academic_prod_old'`. It holds student data, and no backup covers it.
3. If the uploads need restoring too, download the volume backup from S3 to the server, for example into `/root/restore`, then extract it into the volume:

   ```bash
   docker volume ls --format '{{.Name}}' | grep uploads
   docker run --rm -v <that volume>:/data -v /root/restore:/in alpine:3.20 tar xzf /in/<archive> -C /data
   ```

4. Redeploy the API. Start alone would skip `migrate`, which brings an older backup's schema up to date and applies `academic_app`'s permissions again before the API starts.

The restored database still points at the laporan akhir in Drive. One replaced after the backup was taken is in the Drive owner's trash for 30 days: restore it from there, or upload it again from the Wisuda page.

### Onto a new server

1. Get a new Hostinger VPS with Coolify, and do [First-time setup](#first-time-setup) steps 1 to 5 with the same domain. Point the domain's DNS at the new address, and Coolify gets a new certificate.
2. Add the S3 storage. Restore the database with the database resource → Import Backups, picking the backup from S3: the new database is still empty, which is the case the 2026-12-11 test covered. Restore the uploads as in step 3 above.
3. Skip step 6 of the setup: the admin accounts come back with the database.
4. The new Coolify has a new API token, a new address and new resource UUIDs. Set `COOLIFY_TOKEN`, `COOLIFY_URL` and `COOLIFY_APP_UUID` again in both repos ([CI and deploys](#ci-and-deploys), steps 1 to 4), then deploy the latest release's tag to each resource.

### Last test

2026-12-11, on Coolify, into a temporary PostgreSQL 18 resource in a separate project, deleted afterwards. Production wasn't touched and stayed up.

1. **Nightly backup:** the database resource's Import Backup → Storage, `spi-academic-backups`, file path `/data/coolify/backups/databases/spi-team-0/postgresql-database-<uuid>/pg-dump-academic_prod-<epoch>-<id>.dmp` (the live resource's Backups page has it; Check File confirms it's in S3). The 2026-12-09 18:00 UTC backup, 151 KB, downloaded in under a second and restored without errors. Every table matched the live database, except the 2 audit rows and 1 session created after the backup. Coolify asks for your account password before it restores.
2. **Pre-deploy dump:** the 2026-12-08 dump, 136 KB, restored in 2 seconds without errors, into a new database in the temporary container (`docker exec <container> createdb …`, then the dump piped to `pg_restore --no-owner --no-acl --single-transaction`). It holds 21 migrations, so it lacks the tables later ones add; the redeploy in step 4 above adds them.
3. **Uploads:** Coolify's archive is a `.tar.gz` with the volume's contents at its root, so the command above is right as written. The 2026-12-09 archive extracted cleanly; the volume was still empty, so there were no files to check. Coolify's execution list shows every nightly archive stored both on the server and in `spi-academic-backups`.
4. Deleting the temporary resource: untick **Run Docker Cleanup**, which would also remove the older images kept for rollbacks.

The test didn't restore into production or redeploy the API on a restored database.

2026-12-13, restoring over the live database (SAK-99), on this laptop's PostgreSQL 18 with throwaway databases, not on Coolify. A database at migration 0024 was dumped as a pre-deploy dump would be, then migrated to 0028 (0025 adds `prior_course_grades`, with foreign keys to `users`, `student_profiles` and `courses`), and a row was written after the dump.

1. **The old step, `pg_restore --clean --if-exists` over the live database**, on a copy: it exited 1 with 18 errors. `users`, `student_profiles` and `courses` couldn't be dropped and kept their rows, `prior_course_grades` stayed, and the migrations table went back to 25 entries. The next `migrate` then failed with `relation "prior_course_grades" already exists`, which would leave the API down.
2. **Step 2 above**, the new database, `--single-transaction --exit-on-error` and the rename: it restored without errors. A rename made to fail with `-1` left both names as they were. The row written after the dump was gone, `prior_course_grades` was gone, and the migrations table had 25 entries. The older release's `migrate` (up to 0024) ran, the API's own role `academic_app` could read the tables, and migrating forward to 0028 worked too.

2026-12-25, step 2's `create database` and `pg_restore` commands on the production server (Coolify → Servers → Terminal), into a separate database, `academic_restore_test`, dropped after each backup. The live database was only read, and nothing was stopped.

1. **Nightly backup:** the 2026-12-24 18:00 UTC file, from its folder on the server, restored in 2 seconds without errors. All 37 tables had as many rows as in the live database, with 345 students in both.
2. **Pre-deploy dump:** the 2026-12-24 14:46 UTC dump restored in 1 second without errors. The only difference was the migrations table, 35 entries against 36, because the dump is made before the deploy's own migration runs.
3. **Permissions:** in both, `academic_app` could read the same 36 tables as in the live database, before any `migrate`.

The test compared the number of rows in each table, not what is in them.

Not tested on Coolify: stopping the API, swapping the names and redeploying on the restored database. The uploads were last restored on 2026-12-11, when the volume was still empty.
