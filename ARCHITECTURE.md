# Architecture

This file is the rulebook for anyone (person or agent) writing code for the SPI Bali campus system. It covers both repos: `academic-api` (this one) and `academic-web` (its sibling folder). What the system does is in the design spec; how it's built is here.

## 1. How to use this file

- Read it before starting any task. The task plan tells you what to build; this file tells you what to build it with.
- If the code, the plan and this file disagree, stop and ask the owner. Don't pick one quietly.
- Only the libraries listed here are allowed. To add one, add it to the right table in the same commit with one line on why, and only when the job takes more than about 20 lines without it.
- "Not used" (section 10) lists choices that were considered and turned down. Don't bring them back without asking.

## 2. System picture

```
            Browser (staff, lecturers, students, applicants)
                               │ HTTPS, one domain
                    ┌──────────▼──────────┐
                    │ Coolify's proxy     │  HTTPS certificate
                    └──────────┬──────────┘
                    ┌──────────▼──────────┐
                    │ web: Caddy 2        │  security headers
                    │  /       → web build│  (static files, SPA fallback)
                    │  /api/*  → api      │  (academic-api:3000 on Coolify's network)
                    └──────────┬──────────┘
                    ┌──────────▼──────────┐
                    │ api (Hono, Node 24) │──► Sentry (errors, personal data stripped)
                    └───┬─────────────┬───┘──► Google Drive (laporan akhir and MoU PDFs)
                        │             │   ──► Gmail (new employees' temporary passwords)
                        │             │   ──► Kasir SPI (read-only: NIM, Total bayar, Sudah bayar)
                        │             │
            ┌───────────▼───┐   ┌─────▼──────────────┐
            │ PostgreSQL 18 │   │ uploads volume     │
            └───────────────┘   └────────────────────┘
   All of the above: Coolify on one Hostinger VPS. Nightly backups to the VPS and to S3 storage off it.
   Outside: UptimeRobot checks /api/health; Coolify alerts on failed deploys and backups.
```

There is one API process and one database. There are no queues, no caches and no background workers. The 15-minute sync with Kasir SPI runs inside the API process, started from `src/index.ts` like the 6-hour timers. Scale is a few hundred students, and one modest VPS handles that.

## 3. Runtime and tooling

| Tool | Version | Notes |
|---|---|---|
| Node.js | 24 LTS | The API runs `.ts` files directly (type stripping), with no build step. |
| pnpm | 12 | Pinned with `packageManager` in each `package.json`. |
| PostgreSQL | 18 | `postgres:18-alpine` image. From 18 the image keeps data in `/var/lib/postgresql/<major>/docker`, so the volume mounts at `/var/lib/postgresql`. A major upgrade needs a dump and restore (or `pg_upgrade`); changing the tag alone starts an empty database. |
| Caddy | 2 | `caddy:2-alpine` image, the base of the web image (`academic-web/Dockerfile`). |
| Docker Compose | v2 or later | Dev database, and the API's stack on Coolify (`compose.coolify.yml`). |
| Coolify | 4 | Runs production on the VPS: builds a release (a tagged commit on GitHub's `main`) when GitHub Actions deploys it, HTTPS, database and volume backups. Hostinger installs it with the VPS. |

Library versions are whatever is latest stable when a repo is scaffolded, and `pnpm-lock.yaml` is the record. Major upgrades are their own commit with the tests passing.

## 4. API stack (`academic-api`)

| Need | Library | How it's used |
|---|---|---|
| HTTP framework | `hono`, `@hono/node-server` | One app from `createApp()`, base path `/api`. |
| Validation and API contract | `zod`, `@hono/zod-openapi` | Every route is declared with `createRoute`. Request bodies, params and queries are Zod schemas. |
| Database | `drizzle-orm` with `postgres` (postgres.js), `drizzle-kit` | Query builder only; raw SQL only through Drizzle's `sql` template. |
| Password hashing | `@node-rs/argon2` | argon2id with the library defaults. |
| Sessions and auth | written by hand (`src/modules/auth/`) | Better Auth was considered and turned down (section 10). |
| Request ID | `hono/request-id` (built in) | Put on every log line and Sentry event. |
| Logging | `pino`, `pino-roll` for the daily log files, plus `pino-pretty` in dev only | See section 8.3. `pino-roll` rolls the files by day and size and deletes old ones, which would take well over 20 lines by hand. |
| Error tracking | `@sentry/node` | Only when `SENTRY_DSN` is set. See section 8.4. |
| PDF output | `pdfmake` | Transkrip, certificates and later KHS and letters, generated server-side from data (`src/lib/documents.ts`), with its own Roboto font and no file or URL access beyond it. |
| Word output | `docx` | The same transkrip and certificates as .docx, so staff can touch them up before printing. No template engine until SPI sends its templates. |
| Excel and CSV | `exceljs` | Imports and report exports. |
| Email | written by hand (`src/lib/gmail.ts`) | Plain fetch to the Gmail API as SPI's Gmail, scope `gmail.send` only. It builds the MIME message itself, so no mail library is needed for one API call. |
| Zip reading | `jszip` | The zip reader inside `exceljs`, used to cap how much an uploaded .xlsx unzips to before `exceljs` loads it, so the check and the loader read the file the same way. |
| Tests | `vitest` | Against a real Postgres test database. |

### Layout

```
src/
  app.ts  index.ts  env.ts  types.ts  instrument.ts
  db/        client.ts schema.ts migrate.ts
  lib/       shared helpers with no business rules (errors, pagination, passwords, time, request, origin)
  modules/<module>/
    schema.ts    Drizzle tables for this module
    service.ts   business rules, transactions, audit
    routes.ts    createRoute definitions and thin handlers
  scripts/   one-off CLIs (seed-admin, export-openapi)
test/        <module>.test.ts, plus helpers.ts and the setup files
drizzle/     generated migrations
```

- A module may add helper files next to those three when one concern deserves its own file. The auth module, for example, also has `sessions.ts`, `identifier.ts` and `middleware.ts`. Logic with business rules or transactions still lives in `service.ts`. When the service would grow too large, a module may keep read views or one focused write flow, with its transaction, in a helper file next to it; `students/list.ts`, `students/bulk.ts` and `offerings/me.ts` are the existing examples.
- A status period and the magang it begins or ends share one day, stored on both rows. `students/periods.ts` writes and moves the two together: `addStep` adds a status and starts or ends the magang with it, and `moveMagangDay` moves that day from either side's Perbaiki. Other code asks for the step instead of writing the pair. Two places still pair them by hand, and must: a new or imported student's first period, which has no period before it for a step to follow (`insertMagang` with `firstPeriod`), and Urungkan, which removes both.
- Routes stay thin, including the auth routes. They read the validated input, call one service function and return its result. Business rules, permission checks on data ("is this the student's own KRS?") and transactions live in the service.
- A service function takes plain inputs plus an `Actor` (`{ id, ip }`) and writes its audit row in the same transaction as the change.
- A module can import another module's `service.ts` and `schema.ts`, never its `routes.ts`.

## 5. Web stack (`academic-web`)

| Need | Library | How it's used |
|---|---|---|
| UI | `react` | Function components only. |
| Build and dev server | `vite` | Dev proxy sends `/api` to `localhost:3000`, so cookies work the same as in production. |
| Routing | `@tanstack/react-router` with `@tanstack/router-plugin` | File-based routes in `src/routes/`. Access checks run in `beforeLoad` through `resolveAccess`. |
| Server state | `@tanstack/react-query` | All API data goes through queries and mutations. No other state library. |
| API client | `openapi-fetch`, `openapi-typescript` | Types are generated from `../academic-api/openapi.json` with `pnpm gen:api`. Nothing is hand-typed. |
| Components | shadcn/ui on Tailwind CSS v4 with Radix primitives (`shadcn init --base radix`), `lucide-react` icons, `sonner` toasts | Use a shadcn component before writing your own. Radix is the most widely documented base, so agents get it wrong less often. Base UI and React Aria aren't used, which means composition uses `asChild`, never `render`. |
| Searchable pickers | `cmdk` through shadcn's Command | Tempat magang, pembimbing and student search. Keyboard navigation, filtering and listbox roles would take well over 20 lines by hand. |
| Forms | `react-hook-form`, `@hookform/resolvers`, `zod` | Through shadcn's `Field` components, wired with react-hook-form's `Controller` (shadcn's current pattern; its old `form` component is gone). |
| Tables | shadcn Table | Server-side pagination. |
| Charts | shadcn charts (Recharts) | Only the Pimpinan dashboard. |
| Dates | `Intl.DateTimeFormat` | Shown in `Asia/Makassar`. No date library until a task needs date arithmetic, and then `date-fns`. |
| Error tracking | `@sentry/react` | Only when `VITE_SENTRY_DSN` is set. |
| Tests | `vitest`; Playwright from Phase 4 | Unit tests for logic in `src/lib/`; one end-to-end test through the spine: generate classes, the lecturer enters nilai for a kelas kuliah, the student sees them. There is no publish step. |

### Layout

```
src/
  routes/                file routes; paths in Indonesian (/manajemen/pengguna)
  features/<area>/       pages, dialogs and hooks for one area (users, audit, krs, ...)
  components/            shared layout pieces; components/ui/ is shadcn's
  lib/                   api client, auth, portals, guards, formatting, roles
```

- Screens show API error messages as they come (`error.message`, already in Bahasa Indonesia) in a toast or under the form. A request that gets no answer at all (a dropped connection) becomes an `ApiError` with status 0 and a Bahasa Indonesia message in the API client (`networkError` in `academic-web/src/lib/api/client.ts`), so no screen shows the browser's English text.
- Every student and lecturer screen must work at 360px wide. Check it in the browser before calling a task done.

## 6. Conventions

### Naming and language
- Code identifiers are English and use the entity names from spec §6 (`ClassOffering`, `Bill`, `GraduationPeriod`). Domain terms with no clean English word stay as they are: `krs`, `khs`, `ips`, `ipk`, `jurusan`, `dispensasi`, `predikat`, `wisuda`.
- UI text and API error messages are in Bahasa Indonesia. Code comments and commit messages are in English.

### Database
- Drizzle runs with `casing: 'snake_case'`, so TypeScript fields are camelCase and columns are snake_case. Tables are plural (`users`, `class_offerings`).
- Primary keys:
  - Entity tables (users, courses, bills and so on) use `uuid` with `defaultRandom()`.
  - Link tables that only join two things (`user_roles`, offering lecturers, package courses) use a composite primary key on their two foreign keys and get no id column.
  - `sessions` is keyed by the token's SHA-256 hex.
  - `audit_logs` uses a `bigint` identity.
- Every entity table has `created_at`. Tables whose rows people edit also have `updated_at`. Both are `timestamptz`. Link tables can skip them.
- Money is `bigint('...', { mode: 'number' })` holding whole rupiah. Never use floats or `numeric` for money.
- Grade scores are `numeric(5,2)`.
- Fixed sets (roles, statuses) are Postgres enums with lowercase snake_case values (`in_house`, `naik_program`, `tidak_hadir`). The web maps them to labels like "Naik Program".
- Every rule the spec puts on data (uniqueness, one active term, one active StudentProfile, one record per program for a person) has a database constraint or a unique or partial index behind it, in addition to any check in code.
- One student is one `students` row: it holds the NIM, the NIK, the gender and the payment account (Total bayar and Sudah dibayar). `nim` and `nik` are plain unique constraints on that table, so the database refuses a second student with the same one. The payment account is a copy of Kasir SPI's, written only by the kasir sync and by create, import and NIM edit, which read kasir; staff can't type it. `paid_amount` null means kasir has no row for the NIM; a null `total_fee` with a `paid_amount` means kasir's Total bayar is 0, so it is not filled in. A student kasir has a row for can only change NIM to another NIM kasir has (`NIM_LOCKED`). A program is a `student_profiles` row under it. A student who continues to a higher program (Lanjut program) gets a new row with the same NIM and the same payment account, linked to the earlier one by `previous_profile_id`.
- A kelas (`cohorts`) is one jurusan and one intake (year and gelombang), and its students may be of any program (SPI, 2026-11-27). Buat kelas kuliah makes classes from the kurikulum of every program that a member In house or on magang is in; a program whose members are all on Cuti gets none, and Siapkan semester names it. Each student joins only the classes of their own program's kurikulum (`inOwnKurikulum` in `students/classes.ts`), and one student's data counts the courses of their kurikulum that the kelas has no class for this term (`missingClasses`), which tells staff to run Buat kelas kuliah again; before any run in the term it counts their kurikulum at the semester Siapkan semester proposes for the kelas (`nextKuliah` in `src/types.ts` and `kelasPrograms` in `students/classes.ts`, which the plan reads too), so a D1 kelas in its magang term still says so for a student who continued to D2. Lulus ends the kelas membership, and its Urungkan opens it again while the kelas still fits (`followStatus`). A kelas's semester goes up to the longest program among its students. Nothing reads `cohorts.level` any more. It keeps a default only so the previous release still works after a rollback, and the next release drops it.
- A student's class rows (`enrollments`) aren't deleted while a term runs. Leaving marks the row (`left_reason`: a status change keeps it on the class list, marked; a kelas or program move, a removal by hand and a cancelled class take it off), so a re-run of Buat kelas kuliah, a rejoin and Phase 5 attendance can tell what happened. If a status change has already marked a row, the row stays on its list, marked, through a later kelas or program move in that term, so it can still get nilai and still counts for Luluskan. When the student comes back In house, rows of any kelas they left in the meantime come off, and their scores move to the new kelas's class. A class an earlier program of the student holds in the term (Naik program marks that row status, and it stays on its list) is the later program's seat in that class, so no join, Buat kelas kuliah run or hand add gives the later program a second row in it (`earlierEntries` in `students/classes.ts`). Taken out by hand (Keluarkan), that row still keeps the later program out of the class, a kelas move of the later program onto the class included (no row there, and the old kelas's nilai aren't carried: taken out by hand stays out, 2026-12-02), and Tambah mahasiswa of the later program brings the same row back as its seat, with its nilai (`seatRow`; Keluarkan keeps a marked row's `left_at`); a class of the same course in another kelas the later program takes with a row of its own, and the earlier row stays marked in its class as history (2026-12-02). The student sits in the class on the earlier program's row: while the later program is In house, in the class's kelas and holds no row of its own for the course, the class counts the student on that row as if it were never marked, absensi lists and saves them on it (against the row's own entry, where its nilai sits) for the meetings before the row was marked and those on days the later program was In house (`continuedSpansSql`; not the earlier program's own Cuti before the Lanjut, and still the days before a later Cuti), and the nilai sheet and class list name the later program (`continuedAs`, from `continuedAsSql`). A kelas move of the later program takes the seat along: once the new kelas gives it a class of the course, the earlier row is marked moved, as its own rows are, and its scores follow; a move onto a class where an earlier row sits makes that row the seat again and puts the scores from the old kelas on it (`moveClasses`). A row added by hand into a class of the student's own kelas is a kelas row (`source` kelas) and leaves with a later kelas move; only one added into another kelas's class is a retake (`source` manual) and stays, as `src/db/invariants.ts` reads it. A course the student's programs passed in an earlier term (its latest counted final above 0) isn't joined again by a kelas join or by Buat kelas kuliah; a retake is a hand add (`passedBefore`, owner ruling R6, 2026-12-02). A nilai of that earlier row changed later to 0 or empty joins no one either, so the nightly class rule in `src/db/invariants.ts` asks for no row of a course the chain took in an earlier term, whatever its result (`takenBefore`). A newer row of a course with no nilai at all doesn't replace a passed one (`latestCourseNilai`, `passedBefore`, the nilai card's `counts`): a class joined before the dosen finished last semester's nilai is no retake. A newer row with any nilai, a 0 too, is one. Tambah mahasiswa refuses a course in no kurikulum of any of the student's programs, any semester, unless the chain already held it (`COURSE_NOT_IN_KURIKULUM`). A status that takes a student out of In house sets the rows' `left_at` to its Sejak at WITA midnight, never before a row listed from its own day was made, and Perbaiki of that day moves it (`moveLeftDay`), so absensi stops listing them from that day. A kelas move of the later program sets `left_at` of the earlier row it sat on to the move day when the Lanjut marked that row, so absensi keeps the days in between. A kelas move in two saves (through no kelas) carries the nilai of the row left last in each course, and takes the seat along as a one-save move does: the kelas the first save left holds the seat, its `left_at` becomes the move time, and its nilai follow once the new kelas gives a class of the course. A kelas move while the later program isn't In house ends the seat on the day that program left In house, and the seat's nilai follow when it comes back In house (`seatsIn` and `leaveSeats` in `students/classes.ts`). A class Buat kelas kuliah adds mid-semester takes a member who came after the kelas's first run as a `kelas` row dated when they joined. A cancelled class's dosen and jadwal can't change until Pulihkan (`CLASS_CANCELLED`). Pulihkan brings rows back as if the class had run: off the list (moved) for one who left the kelas while still In house, marked (status) for one who left In house first, and off the list for an entry whose chain is Lulus. Pulihkan also puts in the kelas's In house members who joined while the class was cancelled (`joinClasses` for that one class), with the nilai of their row of the course left this term (`copyScores`). Batalkan keeps a `left_at` a row already has, as Keluarkan does, so Pulihkan brings back the day the student left. Migration 0017 relabels hand adds made before this into the student's own kelas. `src/modules/students/classes.ts` keeps rows in step with status changes, kelas moves and Aktifkan semester; a later term that hasn't started just loses the row. A cancelled class (`class_offerings.cancelled_at`) stays, so generation never makes it again. A term closes when staff press Tutup semester (`terms.closed_at`; it stays the active term until Mulai semester of the next one). A term is not started, running or closed; it can't be switched off once started (Nonaktifkan semester was removed 2026-11-29). A ganjil starts in its academic year and a genap in the next, and no two terms share a day; meeting head to tail (31 Jan, 1 Feb) is fine (`TERM_DATES`). Ubah tanggal checks the year only when the start moves, and refuses only a term the new dates overlap that the stored ones didn't, so a term saved before these rules can still have its dates changed. A term ranked below a started one can't be made (`TERM_OLDER`), since Mulai would refuse it. Tambah semester, Ubah tanggal and Hapus semester take `classRowsExclusive`, so these checks see every other term. Hapus semester takes only a never-started term, together with its classes when they are all cancelled and hold no absensi or nilai; a started term stays even with no classes, as Luluskan reads the first one run (`TERM_IN_USE`, whose message names the reason: started, a class not cancelled, absensi or nilai; 2026-12-03). A return to In house share-locks the student's open kelas before it joins (`lockOpenKelas`), and a step over many students takes all of theirs first, in id order, so it never crosses a Buat kelas kuliah run on that kelas; `joinClasses` reads the classes `for share`, so a Batalkan lands first or marks the new row; Buat kelas kuliah locks every class of its kelas in the term `for update` in one statement, in id order, before it checks or replaces any, as Isi dosen otomatis locks the term's classes, so the two can't deadlock. Every class change (students in or out, Batalkan, Pulihkan, dosen, jadwal, pertemuan, absensi) takes `classRowsShared` before it locks the class row and checks the term, so it lands before Tutup semester or finds the term closed; Isi dosen otomatis holds the term row instead, which Tutup also locks, and Ubah tanggal semester takes the class-rows lock exclusive first, as Tutup does. Once a term has started, Ubah tanggal semester won't move its start later than today, than a meeting already gone by that isn't cancelled, or than a meeting with absensi (`TERM_STARTED`), because rows made by Buat kelas kuliah count on absensi lists from the start date. Moving it earlier is allowed, so a start typed too late can be corrected (2026-12-02). Absensi, like nilai, can't be filled in a term that never started (`TERM_NOT_STARTED`). A meeting dated today counts as still to come until its start time (WITA) comes or its absensi is filled, so a dosen or jadwal change made in the morning reaches the afternoon class, and a class that has begun keeps the dosen who is teaching it. Ubah pertemuan that changes nothing leaves the meeting unedited (except a flagged one, which it keeps as an extra). A room switched off (`rooms.is_active`, PATCH `/api/rooms/{id}` with `isActive`) leaves the pickers (`GET /api/rooms?active=1`; without it the list has every room) and is refused for a jadwal row or meeting that didn't already have it (`ROOM_INACTIVE`); the rows that have it keep it. The jadwal and dosen editors send the list they started from (`before` on PUT `/api/class-offerings/{id}/slots` and `/lecturers`). If the class's rows differ from it, in any order, the save is refused with `STALE_CLASS` (409), so a second staff member's save can't wipe out the first one's without anyone noticing. A save without `before` replaces whatever is there. A term switched off without closing exists only in data from before (or a rollback to v1.2.1): classes there stay as they are until Mulai of that term catches them up. Mulai refuses while the active term isn't closed, refuses when a started term ranks later, and closes any skipped earlier term. Before closing a skipped term that never started, Mulai deletes its rows that hold no score. A closed term's classes and rosters don't change: while the active term is closed, `classes.ts` skips its rows and only handles later terms. `terms.started_at` is set by the first Mulai, and `termStartedSql` (`terms/schema.ts`) is the one definition of started: started_at set, active, or closed. Lulus deletes the entry's rows in never-started semesters when they hold no score, and nothing that holds a score is deleted. One course per term per student is the partial unique index `enrollments_one_course_per_term`, one semester per kelas per term the exclusion constraint `class_offerings_one_semester_per_kelas` (btree_gist), and each class keeps the SKS it was made with.
- Nilai mata kuliah are five score columns on `enrollments` (kehadiran, tugas, sikap, praktik, ujian; 0 to 100, empty means not entered, 0 is a real score). Each class keeps its five weights on `class_offerings`, filled by a trigger like SKS, so a later curriculum change doesn't move them. The final is worked out on read by `finalScoreSql` (`offerings/nilai-math.ts`) and never stored; it is empty while a component with weight above 0 has no score. Nilai magang, nilai ujian laporan magang, a D3's nilai tugas akhir and a final nilai mata kuliah all pass when above 0. The dosen of a kelas kuliah writes its nilai while its semester is started and active, and for `NILAI_GRACE_DAYS` (14) WITA days after Tutup semester, also once the next semester has started (owner ruling R5, 2026-12-02: the nilai period runs into the next semester). A term closed by a later Mulai without ever running gives no such days. `/api/me/teaching` lists the active term's classes and those of a closed term still in its days, each with its own `term`. Staf Akademik can also write it after the semester closes, with no limit. Nobody can write it in a semester that never started or in a cancelled class, or once the entry or a later entry in its chain is Lulus (`lockedByLulus`; the nilai sheet marks those rows `locked`). One save is one audit row. A save takes the rounds lock and then `classRowsShared`, so it either lands before Tutup semester or finds the semester closed. Each kelas kuliah has an Excel template and import.
- A program entry's study status is a history of dated rows in `status_periods`, with one current row per entry. The views `current_periods` and `latest_magang` read it. Wisuda is stored as facts (the registration, the fee date, attendance), and the `wisuda_status` view works out the word. The laporan akhir belongs to the magang row. Program structure (SPI, 2026-12-01; `PROGRAM_STRUCTURE` and `hasTugasAkhir` in `src/types.ts`, the same for every jurusan): D1 magang in semester 2 and no tugas akhir; D2 magang in semester 4; D3 magang in semester 4 and a tugas akhir in semester 6. Each semester's kind (`SEMESTER_KINDS`, `semesterKind`) is kuliah, magang or tugas akhir: D1 kuliah 1, magang 2; D2 kuliah 1–2, magang 3–4; D3 as D2, then kuliah 5 and tugas akhir 6. A magang or tugas akhir semester has no kuliah, so its kurikulum package stays empty (`SEMESTER_TANPA_KULIAH` on the board and per row in the import) and the class plan does not call it empty. The class plan counts the terms gone by since the kelas's last classes: a kelas with In house students is proposed the semester those terms reach when one of its programs has kuliah in it (a D3 kelas back from its magang year goes from 2 to 5), otherwise the plain next semester (the term right after semester 2 is 3, as its students are still In house when it is prepared). The web mirrors the table in `src/lib/labels.ts`. Urungkan lanjut program (`cancelContinue`) deletes the classes the new entry joined by itself (source `generated` or `kelas`) and refuses with `CONTINUE_IN_USE` once one has a nilai, an absensi or was added by hand (`manual`), since a D2 semester 1 kurikulum puts a mid-semester Lanjut program straight into its kelas's classes (owner, 2026-12-01). It opens the kelas membership Lanjut program ended (while that kelas still fits), so Riwayat kelas shows no leaving and the earlier program's rows come back as on any return to In house. Back into no kelas, those rows stay marked status and keep counting, and the next kelas the student is put in takes them over with their scores (`moveClasses`), as Urungkan of a Lulus does. What the old pages called the nilai tugas akhir is the **nilai ujian laporan magang** (the laporan's nilai, graded by the **dosen penguji laporan magang**); the database columns keep their old names (`magang.tugas_akhir_score`, `examiner_id`), only the code and screens say ujian laporan. A D3's tugas akhir is its own table (`tugas_akhir`, one row per entry), a PDF in Google Drive like the laporan with its own dosen penguji and nilai: `POST /api/magang/tugas-akhir` (Staf Akademik, after the laporan is in and both magang nilai pass, `MAGANG_BELUM_LULUS` otherwise), `/undo` (refused while a nilai is given, `NILAI_ADA`), `PATCH /api/magang/tugas-akhir/nilai`, and the penguji's own nilai through `PATCH /api/me/nilai`. Staf Akademik can pick the penguji before the document is uploaded; a penguji-only row is harmless, shows nothing as a tugas akhir and is deleted with Urungkan lanjut program. A tugas akhir pins its magang: Mulai magang (again) and Urungkan lanjut program refuse with `TUGAS_AKHIR_ADA`, as do Urungkan unggah laporan and a Program edit to D1 or D2, until Urungkan unggah tugas akhir (the Program edit deletes a penguji-only row). An entry's magang is its own latest, or after Naik program, when it has none, the one of the entry it continued from if both programs have their magang in the same semester (D2 to D3; a D1 magang never counts for D2). `latest_magang` does this (`carried`) and `countedMagang` (`magang/nilai.ts`) reads it; Luluskan, the laporan upload and its Urungkan, the lists, the Nilai filter, the transkrip and the wisuda read nothing else. The earlier entry's nilai and laporan stay editable through the later entry while neither is Lulus: once the earlier entry is Lulus (it went on to D3 after Luluskan), `applyNilai` refuses with `NILAI_TERKUNCI` and the laporan upload and its Urungkan with `LAPORAN_TERKUNCI`, since that Lulus stands on them.
- Only Luluskan makes a student Lulus (owner, 2026-11-28). It needs the laporan akhir, a nilai magang and a nilai ujian laporan magang above 0 (a 0 fails), for a D3 the tugas akhir and its nilai above 0, every mata kuliah the entry took in a started semester passed, and biaya kuliah lunas. The entry's earlier entries in the `previous_profile_id` chain count too. A mata kuliah passes when its latest final nilai is above 0 (`courseGaps`, `offerings/nilai-math.ts`); a newer row with no nilai at all doesn't count as latest against a passed one. The student page's syarat lulus (`courseGaps` on one student's answers), the Magang page's Nilai filter (`nilaiStateSql`) and the dashboard's siap diluluskan count read the same check, so they never say ready when Luluskan would skip. Luluskan checks in this order: In house with a finished magang, the laporan, nilai magang, nilai ujian laporan magang, for a D3 the tugas akhir and its nilai (`TUGAS_AKHIR_BELUM_ADA`, then `NILAI_BELUM_ADA` or `NILAI_TIDAK_LULUS` naming the tugas akhir), then the kurikulum (`KURIKULUM_BELUM_SELESAI`: every semester of the program's kurikulum that has a mata kuliah needs a kelas kuliah of the entry or its chain, from semester 1. A chain from before the system counts from the first semester it has class rows instead, and one with no class rows isn't checked. A chain is from before the system when its first entry came from a program elsewhere or has an intake that began before the first semester that started here (Reguler in the Ganjil of its year, Non-reguler in the Genap; fixed 2026-12-03) (`started_at`; a term closed by a later Mulai without running doesn't count), or when none has started yet (owner ruling R2, revised 2026-12-02). Coming in by the Excel import is no sign, since new intakes come in that way too), then mata kuliah and biaya kuliah lunas. The Nilai filter (`nilaiStateSql`), the student page and the siap diluluskan count read the same checks. The wisuda gelombang is decided by `latest_magang.final_received_on`: the laporan's day, and for a D3 the tugas akhir's day (null until it is in, so a D3 waits with no day until then); `src/db/invariants.ts` has a rule for a waiting Lulus without it. A D3 made Lulus before the tugas akhir rule has none, so the wisuda steps fall back to its laporan's day (`joinDaySql`, `graduation/rounds.ts`) and one old row never stops a gelombang from opening. The Magang page's Tugas akhir list holds D3 entries between the laporan and the tugas akhir document. The nilai import has a Nilai tugas akhir column for D3. The transkrip (`students/documents.ts`) puts "Semester {magang} · Magang" among the class blocks in semester order and, for a D3, "Semester 6 · Tugas akhir" last. Luluskan first takes the class writers' locks (`classRowsShared` and a key share on the student's kelas rows and their cancelled class rows), so no class row lands between the check and Lulus. Uploading the laporan never makes Lulus. Both nilai and the dosen penguji are columns on the magang row, so a repeated magang has its own; a failed nilai magang opens Mulai magang again. The table only checks that a nilai is 0 to 100. `magang/nilai.ts` and `src/db/invariants.ts` tie a nilai to the Kembali, the laporan and the penguji, so the release before still works after a rollback (it can undo a laporan that has nilai on it). Lulus rows the upload made before this keep `lulus_via` 'unggah' and are still undone with Urungkan unggah laporan. A dosen gives their own nilai on the dosen portal's Nilai page: the pembimbing the nilai magang, the dosen penguji laporan magang the nilai ujian laporan magang, the dosen penguji tugas akhir the nilai tugas akhir. That nilai counts at once, and Staf Akademik can still change it. Only Staf Akademik picks the penguji, and they can also import nilai from Excel.
- Every program entry has an Angkatan (`student_profiles.angkatan` is NOT NULL) and every student's account a No HP. A No HP is stored as `lib/fields.ts` Phone normalizes it (`users_phone_format`). Staff accounts may have none, so the rule for students lives in the `students_phone_required` trigger, which reads both `users` and `students`.
- The form and the import refuse a NIK another student has, and the unique constraint catches two saves at the same instant.
- All migrations were squashed into one baseline (`drizzle/0000_baseline.sql`) once, before the first deploy. It builds an empty database and holds the triggers Drizzle can't express, which are written by hand at its end. The rules below apply from the first deploy on.
- Migrations come from `pnpm db:generate`. Generated SQL can be edited before its first commit (for data backfills), never after. They run in the `migrate` container of `compose.coolify.yml`, after its `backup` container dumps the database and before the new API starts. From the first deploy on, they must keep the previous release working, both while it runs until the restart and after a rollback to it: add things first, and drop or rename them in a later release, once the code no longer uses them. `test/migrations.test.ts` fails on a statement that would break the previous release (a drop, a rename, a type change, `SET NOT NULL`, `DROP DEFAULT`, or a new `NOT NULL` column without a default) unless a `-- rollback-safe: <why>` line sits above it, saying which release stopped using what it removes. It only looks for those statements. A new check constraint, trigger rule or enum value can still trip the previous release, so think those through by hand.
- Two Postgres roles. The owner (`DATABASE_OWNER_URL`) runs migrations, backups and dev tools. The API logs in as `academic_app` (`DATABASE_URL`), which can read and write rows and nothing else: no schema changes, `audit_logs` is add-only, and `users` rows can't be deleted (deleting one would blank `actor_id` on its audit rows; accounts are deactivated instead). `src/db/roles.ts` sets this up after every migration, so new tables are covered without extra grants.
- The API's connections cut off any statement after 30 s and any transaction left idle for 60 s (`src/db/client.ts`). Long work belongs outside a single statement or an open transaction.
- Anything that changes more than one row, or writes an audit row, runs in `db.transaction`. The one exception is the kasir sync (`modules/kasir/service.ts`): it writes one student per statement on purpose, so it never holds more than one row lock while graduation share-locks students.

### Time
- Containers, Postgres and tests all run in UTC. Nothing sets `TZ`, and code must never depend on the process or database timezone. The Vitest config sets `TZ=UTC` so a hidden dependency shows up as a failing test.
- Anything that depends on the WITA calendar goes through `src/lib/time.ts` (API) or `src/lib/format.ts` (web), which always pass `Asia/Makassar` explicitly. That covers "today", "is it past the deadline", the year in a NIM or letter number, and grouping by day.
- In SQL, convert explicitly (`created_at AT TIME ZONE 'Asia/Makassar'`) when grouping or comparing by WITA day.

### API
- Paths are `/api/<plural-kebab-case>` (`/api/users`, `/api/class-offerings/{id}/grades`).
- JSON fields are camelCase. Timestamps are ISO 8601 strings in UTC. Calendar dates (birth date, filter days) are `YYYY-MM-DD` and mean a WITA day.
- Lists take `page` and `pageSize` (default 20, max 100) and return `{ items, page, pageSize, total }`.
- Errors always look like `{ "error": { "code": "SNAKE_CASE_CODE", "message": "Pesan dalam Bahasa Indonesia", "details"?: ... } }`, thrown as `AppError`.

| Status | Use |
|---|---|
| 400 | A business rule says no (`CANNOT_DEACTIVATE_SELF`, `KRS_UNPAID`). |
| 401 | Not logged in, or the session expired. |
| 403 | Logged in but the role isn't allowed, or the password must be changed first. |
| 404 | Not found, and also when the record exists but belongs to someone else, so existence isn't leaked. |
| 409 | Conflicts with existing data (`EMAIL_TAKEN`). |
| 413 / 415 | Upload too large or wrong type. |
| 422 | Request failed Zod validation (`VALIDATION_ERROR`). |
| 429 | Too many attempts. |

- Named response shapes are registered as OpenAPI components (`.openapi('UserSummary')`) so the web gets readable type names.
- Every import route takes `?dryRun=1`: all checks run, nothing is written, and the answer is the number of rows that would go in. An import can't be undone, so the web import dialog always checks first and sends the same bytes again when staff confirm.
- After changing any route, run `pnpm openapi:export` and commit `openapi.json`. A test fails if it's out of date. Then run `pnpm gen:api` in `academic-web`.

### Git and docs
- One branch per phase (`phase-1-foundation`), merged to `main` when the phase is done. Commit messages use `feat:`, `fix:`, `chore:`, `test:` and `docs:`.
- `docs/superpowers/` is gitignored and never committed.
- Any doc written for the owner (READMEs, this file) goes through the `humanizer:humanizer` skill before it's committed.

## 7. Security rules

- Public routes (no login) are a fixed list. Adding one means adding it here:
  - `GET /api/health`
  - `POST /api/auth/login`
  - when PMB comes back (deferred, see the spec), the applicant self-registration routes: listing open admission periods, and creating an applicant account
- Every other route uses `requireAuth`, which also enforces the forced password change. Only `me`, `logout` and `change-password` use `requireSession` instead.
- Public write routes are limited per IP. They use the same audit-log counting as the login limit, plus a hidden honeypot field that real users leave empty. A CAPTCHA (Cloudflare Turnstile) gets added only if abuse actually happens.
- Role checks use `requireRole(...)` on the route. Ownership checks (a lecturer's own offering, a student's own bill) happen in the service, using the user from the session, never an ID sent by the client.
- Sessions are 32 random bytes in an httpOnly, Secure, SameSite=Lax cookie called `sid`. Only the SHA-256 of the token is stored. Sessions are revoked on logout, password change, password reset and deactivation, and when a student's status becomes Keluar. A student whose every program entry is Keluar or Naik program can't use the system: the login answers the same 401 as a wrong password, and a session they still hold stops working on its next request (`auth/identifier.ts`). An account that also holds an employee role is someone who works here now, and is not affected. The API deletes expired sessions at startup and every 6 hours, because each one keeps an IP address and browser string.
- When a login email doesn't exist, the code still verifies against a dummy argon2 hash, so the response takes as long as a real wrong password and doesn't reveal which emails exist.
- Failed logins are limited to 5 per account per 15 minutes. When the identifier matches an account, the count is kept against the user ID, so a student's email and NIMs share one limit. When it matches nothing, the count is kept against the identifier, trimmed and lowercased.
- Failed logins are also limited to 50 per IP address per 15 minutes, so one address can't spray guesses across many accounts. IPv6 addresses count per /64, because one customer holds a whole /64. The limit is high because a whole campus Wi-Fi shares one address. It's counted in the API's memory (`src/lib/attempt-limiter.ts`), so a restart clears it. It keeps at most 50,000 addresses, dropping the oldest first. It has to move to Postgres if the API ever runs as more than one process. The address comes from the first entry of `X-Forwarded-For`. The web container's Caddy replaces that header with the client address it reads from Coolify's proxy, right to left and trusting only private addresses (`academic-web/Caddyfile`), so a client can't fake it. Caddy also sends `PROXY_SECRET`, and the API trusts the header only on requests that carry it (`src/lib/request.ts`), so another container on Coolify's network can't fake it either. A CDN proxy in front (Cloudflare's orange cloud) would make every visitor share its addresses, so the DNS record stays DNS-only. State-changing requests with a foreign `Origin` header get a 403.
- Files the system keeps (payment proofs, applicant documents, submissions, materials) go through `saveUpload` (10 MB limit, extension and file-signature check). They're only read back through `GET /api/files/{id}` with `canReadFile`, and are never public. The two exceptions are the laporan akhir and the partners' MoU documents, which go to Google Drive (§8), each in its own folder. Whoever a folder is shared with can open every file in it, so share it as Viewer, and only with people who may see all of them.
- Import spreadsheets (.xlsx or .csv, 10 MB limit) are parsed in memory and never written to disk or kept. They're full of personal data, and only the imported rows matter. Before exceljs loads an .xlsx, `safeWorkbook` in `src/lib/spreadsheet.ts` counts the unzipped bytes and takes out the dropdown, merged-cell and column ranges from every sheet and the named ranges from the workbook, because exceljs builds an object for every cell such a range covers and a dropdown or a name on a whole column would freeze the API. It picks the sheet and workbook entries with the same tests exceljs uses, so no entry exceljs would load is left uncleaned; check those tests again when exceljs is upgraded. A formula's result goes through the same checks as a typed value, so a NIK looked up from a number cell is refused like one typed into it. With several sheets, the one named "Data" is read; without it, only one sheet may hold rows.
- The kasir key (`KASIR_API_KEY`) goes only in the `X-Api-Key` header of requests to `KASIR_URL`. The URL must be HTTPS outside localhost, and the client refuses redirects so the key can't follow one to another host. The key is never logged or sent to Sentry.
- Never log or send to Sentry: passwords, temporary passwords, session tokens, cookies, request bodies or query strings.
- A new employee's temporary password may be emailed only to that account's own address (Pegawai → Tambah, ticked by default), through SPI's Gmail. The email goes out after the account is saved, so a failed send never undoes the account: the admin still sees the password once and hands it over in person.
- A temporary password (a new account's or a reset's) works for 7 days from when it was set (`users.password_set_at`). After that, a login with the right password gets `TEMPORARY_PASSWORD_EXPIRED` and Admin Sistem has to reset it; an Admin Sistem's own is reset by running `pnpm seed:admin` again with its email (any other account's email is refused). Migration 0019 starts the 7 days of a temporary password still unused at that release. A wrong password still gets the usual answer, so a stranger learns nothing.
- Secrets live in `.env` (dev) and in each Coolify resource's environment variables (production). None of them is ever committed. The database owner's URL goes only to the `backup` and `migrate` containers; the API container's environment never has it.
- Raw SQL is only written through Drizzle's `sql` template tag, never built by joining strings.
- Caddy sends a Content-Security-Policy (`academic-web/Caddyfile`). Only our own scripts run: no inline scripts and no `eval`. The browser only talks to our own origin and Sentry, and no other site can frame the app. Styles allow inline because sonner and Radix's scroll lock add `<style>` tags at runtime. Loading anything from another site (a script, font, image or API) means adding it to the policy and walking the app in a browser to check for violations.
- Before each production deploy, `pnpm audit --prod` must show no high or critical issues, or each one needs a written reason. `pnpm check` runs it: run it before pushing, and GitHub Actions runs it again before every release.

## 8. Infrastructure and operations

### 8.1 Environments

| Environment | What runs |
|---|---|
| Dev | `docker compose up -d` runs Postgres with two databases: `academic_dev` for the app and `academic_test`, which only the tests use. Production's database is `academic_prod`, in its own Postgres on the VPS. The API and web run on the host with `pnpm dev`. |
| Production | Coolify on one Hostinger VPS: a PostgreSQL resource, the API stack (`compose.coolify.yml`: `backup`, `migrate`, `academic-api`) and the web image (`academic-web/Dockerfile`). Only Coolify's proxy is public; the API and the database have no domain or published port. |

There is no staging server. `pnpm check` in both repos is the gate before pushing `main`, and GitHub Actions runs it again on every push. Releasing and deploying are a separate step, done by hand (section 8.6).

### 8.2 Environment variables

| Variable | Where | Default | Purpose |
|---|---|---|---|
| `DATABASE_URL` | api | none | Postgres connection, as the `academic_app` role |
| `DATABASE_OWNER_URL` | backup and migrate, dev tools, tests | unset | Postgres connection as the owner. Never given to the running API |
| `APP_VERSION` | api | `dev` | The deployed commit (Coolify's `SOURCE_COMMIT`), shown by `/api/health` |
| `APP_ORIGIN` | api | none | The only Origin allowed on state-changing requests |
| `UPLOAD_DIR` | api | `./uploads` | Where uploads are written (`/data/uploads` in production) |
| `PORT` | api | `3000` | API port |
| `LISTEN_HOST` | api | unset | The address the API listens on. Unset means every interface, which the container needs. `pnpm dev` and the practice copy set `127.0.0.1`, so other machines on the same Wi-Fi can't reach them |
| `COOKIE_SECURE` | api | `true` | `false` only for local http dev |
| `SESSION_TTL_DAYS` | api | `7` | Session lifetime, extended while in use |
| `LOG_LEVEL` | api | `info` | Pino level |
| `LOG_DIR` | api | unset | Also write the log to daily files here (`/data/logs` in production) |
| `SENTRY_DSN` | api | unset | Turns Sentry on |
| `SENTRY_ENVIRONMENT` | api, web | `production` | Tags events |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | api | unset | The Google OAuth client (type Desktop app) the Drive uploads use |
| `GOOGLE_REFRESH_TOKEN` | api | unset | From `pnpm drive:auth`, signed in as the Drive's owner; unset means uploads answer "Google Drive belum diatur" |
| `GOOGLE_DRIVE_FOLDER` | api | `Akademik/Laporan-Mahasiswa` | The folder path in My Drive; the app makes it on the first upload |
| `GOOGLE_DRIVE_MOU_FOLDER` | api | `Akademik/MoU-Mitra` | The folder for the partners' MoU documents, made the same way |
| `GMAIL_REFRESH_TOKEN` | api | unset | From `pnpm gmail:auth`, signed in as SPI's Gmail; unset means no email goes out and the admin hands passwords over in person |
| `KASIR_URL` | api | unset | The `api_akademik.php` address on Kasir SPI. HTTPS, except `localhost` and `127.0.0.1` in dev. With both unset, nothing syncs and the payment card says the data isn't available. With only one set, the API won't start |
| `KASIR_API_KEY` | api | unset | The key Kasir SPI expects in `X-Api-Key`: 64 lowercase hex characters (`openssl rand -hex 32`), the only kind it accepts. `pnpm kasir:fake` is the stand-in for dev and the practice copy |
| `VITE_SENTRY_DSN` | web (build time) | unset | Turns Sentry on in the browser |
| `API_UPSTREAM` | web (Caddy) | none | The API on Coolify's network: `academic-api:3000`, its compose service name, which stays the same across deploys |
| `PROXY_SECRET` | api, web (Caddy) | unset | The same random value on both; only requests carrying it may set the client address. Unset in dev and tests, required in production |

`src/env.ts` parses the API's variables with Zod at startup, and the process exits with a clear message if one is missing or invalid.

### 8.3 Logging
- Pino writes JSON to stdout. Every line has `requestId`, and `userId` once a user is known.
- One access line per request: method, path without the query string, status and duration in ms.
- The `redact` option removes `req.headers.cookie`, `*.password`, `*.currentPassword`, `*.newPassword`, `*.temporaryPassword` and `*.token`. Request bodies are never logged.
- In production, read them in the API resource's Logs tab in Coolify, which only goes back to the last deploy. With `LOG_DIR` set, the API also writes them to files through `pino-roll` (`src/lib/logger.ts`). `info.<UTC date>.<n>.log` gets every line and `error.<UTC date>.<n>.log` gets only the errors. A file rolls over each UTC day or at 20 MB, and the newest 14 of each kind are kept. In production they go to the `logs` volume, which isn't backed up because the lines hold user IDs. How to read them is in `deploy/README.md` (Monitoring).
- Coolify's installer sets Docker to rotate container logs; check once that `/etc/docker/daemon.json` on the VPS has `log-opts` with a `max-size`.
- `pino-pretty` is used in dev only, through the `dev` script.
- The audit log (database) and the application log (stdout) are separate. Business events go in the audit log; technical events go in the application log.

### 8.4 Error tracking (Sentry)
- API: `src/instrument.ts` is loaded before the app with `node --import ./src/instrument.ts`, in both the `dev` script and the Docker `CMD`. It calls `Sentry.init` when `SENTRY_DSN` is set, with:
  - `tracesSampleRate: 0`, so only errors are sent, with no performance tracing;
  - a `dataCollection` setting that turns off user info, cookies, request bodies, query strings, stack-frame variables and database query data (Sentry v11 replaced `sendDefaultPii` with this);
  - a `beforeSend` that deletes `request.data`, `request.cookies`, `request.query_string` and every request header except `user-agent`.
- `handleError` reports only unexpected errors (anything that isn't an `AppError`, which means the 500s). The user is set as `{ id }` only, and the tags are `requestId` and the route path.
- Web: `@sentry/react` with the same `beforeSend` rules. Session Replay is off. Route error boundaries report to Sentry.
- Sentry's free tier is enough. If the quota fills up, fix the errors filling it before paying for more.

### 8.5 Uptime and backups
- UptimeRobot (free tier) checks `https://<domain>/api/health` every 5 minutes and alerts the owner. The health route runs `select 1`, so it fails when the database is down.
- Coolify backs up the database and the uploads volume every night at 02:00 WITA (`0 18 * * *`, because the server clock is UTC), keeps 14 days on the VPS, and copies them to S3-compatible storage off the server. It alerts the owner when a backup fails or a day passes without one.
- Every API deploy also dumps the database before migrating (`compose.coolify.yml`'s `backup` service), kept 14 days on the VPS, for undoing a bad migration.
- The S3 destination is the owner's decision. Until it's set up, backups exist only on the VPS: write it down as an open risk.
- Laporan akhir aren't on the server: they go to Google Drive (`src/lib/google-drive.ts`, plain fetch, scope `drive.file`, so the app only sees what it made). The database keeps the Drive file id and name. No page links to Drive and the API never sends a Drive id or link (owner, 2026-12-04). People download the files through the API, which reads them with the app's own Drive sign-in (`src/lib/pdf-download.ts`): Staf Akademik and Pimpinan from the student page (`GET /api/students/{id}/laporan` or `/tugas-akhir`), dosen from their Nilai page (`GET /api/me/nilai-students/{id}/laporan` or `/tugas-akhir`), and the MoU from Mitra (`GET /api/partners/{id}/mou`). The folders stay unshared. Drive holds the only copy and the backups don't cover it: a replaced or removed laporan sits in the Drive owner's trash for 30 days, then it's gone. A dead Google sign-in shows as "Akses Google Drive perlu diatur ulang" and reaches Sentry; the API checks it every 6 hours. The partners' MoU documents (Mitra page) go to Drive the same way, into the `GOOGLE_DRIVE_MOU_FOLDER` folder.
- How to restore is in `deploy/README.md`: stop the API, restore the database and the uploads, then redeploy the API so migrations run. It was tested on 2026-11-07 with the previous setup and must be tested again on Coolify before go-live, then after any change to the backups, the restore steps or the Postgres version.
- Backups don't include Coolify's environment variables. Keep a copy of them in a password manager, because a new server needs the domain, the Google and Gmail tokens and the Sentry DSNs.

### 8.6 Deploying
- Phase 1 delivers a stack that's ready to deploy and has been checked locally. The first real deploy needs a VPS and a domain, which SPI provides (Phase 0 checklist), and it has to happen before go-live.
- The VPS comes from Hostinger with Coolify installed. SSH takes keys only (root too, with a key, because Coolify manages the server as root over SSH). Hostinger's firewall, which sits outside the server so Docker can't publish past it, lets in only 22, 80 and 443 once Coolify's dashboard has its own domain. Setup steps are in `deploy/README.md`.
- Releases and deploys are manual, and each repo has its own versions (`v1.4.0`). Auto Deploy is off on both Coolify resources, so a push to `main` deploys nothing. The repo's Release workflow, run by hand with patch, minor or major picked, runs the checks on main's latest commit, tags it with the next version and writes a GitHub Release. With **deploy** ticked it then runs the Deploy workflow, which sets the resource's commit to the tag's through Coolify's API, asks Coolify to deploy, and waits until the deploy ends. Coolify builds that commit (the API stack or the web image) and swaps it in; the run fails if Coolify built any other commit, or if the site doesn't answer within a minute (for the API, `/api/health` with the release's commit). Rolling back is a deploy of an older tag; for the API only the previous release is safe (the migration rules above). Neither touches the database.
- GitHub Actions in each repo: `ci.yml` runs `pnpm check`, actionlint on the workflow files (with ShellCheck on their scripts) and a build of the production image on every push and pull request, and `release.yml` runs it again before tagging; the API's job gets a Postgres 18 service for the tests. `deploy.yml` deploys a tag that `release.yml` made, after a release or by hand. Coolify's own Deploy and Redeploy buttons rebuild the release Coolify is set to: they're for building it again after an environment change, a fixed failed deploy or a restore.
- Coolify has no rolling updates for Docker Compose, so the API is down for a few seconds on every deploy, and stays down if its backup or migrate step fails. The web resource (Dockerfile) swaps containers only once the new one passes its health check.
- Seed the first admin from the API container's terminal in Coolify: `node src/scripts/seed-admin.ts --email ... --name ...`.

## 9. Testing rules

- Work test-first, as the plans lay out: write the failing test, watch it fail, implement, then watch it pass.
- API tests hit the real `academic_test` database through `app.request()`. Don't mock the database or Drizzle. Each test starts with empty tables.
- Every business rule in spec §9 has a test, and so does every permission boundary (wrong role, other person's record).
- Web unit tests cover the logic in `src/lib/`. Screens are checked by hand against the steps in each task, at 360px for student and lecturer screens.
- No snapshot tests.
- `test/student-flow-walk.test.ts` fires random sequences of staff actions at the mahasiswa flow and checks its rules in the database after each one. It is seeded, so a failure names the seed and step that reproduce it. The suite runs a short walk. Before a release that touches the flow, run a long one: `WALK_SEEDS=24 WALK_STEPS=1000 pnpm vitest run test/student-flow-walk.test.ts`. A new rule on students or wisuda gets a line in `src/db/invariants.ts`, which the walk and the nightly data check on production (`src/scripts/check-data.ts`, deploy/README.md) share. Add `--silent=false` to see which answers and states the walk reached.
- `test/races.test.ts` sends two requests at the same instant for the pairs that once broke a rule (magang starting while the pembimbing is switched off, Urungkan kembali against switching the replacement pembimbing off, Tandai sudah bayar against Catat kehadiran dan tutup, Koreksi kehadiran against Buka gelombang baru, a kelas move during Buat kelas kuliah for the old kelas, Buat kelas kuliah during Aktifkan semester, Kembali dari tempat magang against Unggah laporan akhir, Urungkan kembali against Unggah laporan akhir, Luluskan against Simpan nilai, Tutup semester against a kelas move, Tutup semester against a dosen's Simpan nilai mata kuliah (both go through now, in the 14 days), Tutup semester against a class change such as taking a student out, Luluskan against Simpan nilai mata kuliah, Luluskan against Mulai semester, Buat kelas kuliah and Pulihkan of a class, Unggah tugas akhir against Simpan nilai ujian laporan magang, two Admin Sistem taking each other's role or switching each other off, Urungkan of a Lulus against a gelombang change of its kelas, Ubah tanggal semester against a class change, Buat kelas kuliah with a new semester number against Pulihkan of one of the kelas's classes, a return to In house against Buat kelas kuliah of a new course for the kelas, a kelas move against Batalkan of a class of the new kelas, Hapus semester against Pulihkan of its cancelled class, Buat kelas kuliah for two kelas against Isi dosen otomatis). For a longer run: `RACE_N=30 pnpm vitest run test/races.test.ts`.
- `test/transition-table.ts` and `test/permission-table.ts` hold what the flow and the roles must do, written from the designs and the owner's decisions; `transitions.test.ts` and `permissions.test.ts` run them. A new action or status gets rows there (the tugas akhir upload, undo and nilai have theirs), and a new route a row in the permissions table (the test fails without one). `node test/render-rule-tables.ts` rewrites the copy Staf Akademik signs off (`docs/usability/aturan-alur-mahasiswa.md`).
- Usability sessions with staff run on a practice copy: `pnpm latihan:reset` and `pnpm latihan:api` (API), `pnpm dev:latihan` (web); the kit is `docs/usability/kit.md`.
- A task is done when `pnpm test` and `pnpm typecheck` (API), or `pnpm test` and `pnpm build` (web), pass.

## 10. Not used, and why

| Turned down | Reason |
|---|---|
| Better Auth (and other auth libraries) | Our needs are narrow and specific: NIM or email login, a forced password change, admin-only resets, a per-account login limit, every auth event audited in the same transaction, and one OpenAPI contract. A library would add a second API style and error format for features we don't use. |
| Prometheus and Grafana | Two extra services on a small VPS for a few hundred users. Uptime checks, Sentry and logs answer the questions that come up. If metrics are ever needed, add `@hono/prometheus` with Grafana Cloud's free tier. |
| Redis, queues, background workers | Nothing in the spec needs them at this scale. |
| Express or Express middleware | We use Hono and its built-in middleware. |
| axios | `openapi-fetch` (web) and `fetch` (API) cover it. |
| Redux, Zustand or other global state | Server state lives in TanStack Query. The little UI state there is lives in components. |
| TanStack Table | Not until a screen needs client-side sorting or column features. |
| Moment, Day.js, Luxon | `Intl` for display, and `date-fns` only if date arithmetic shows up. |
| Puppeteer, Playwright or Chromium for PDFs | Too heavy for the VPS. pdfmake covers it. |
| React-PDF on the server | Needs JSX on the API, which Node's type stripping can't run. |
| SheetJS (`xlsx` from npm) | The npm release is stale, and newer versions ship outside npm under different terms. |
| An ORM other than Drizzle, or raw `pg` | The codebase keeps one way of talking to the database. |
| Microservices or a separate auth service | One API process is enough and simpler to run. |
| A column on `status_periods` naming the step that began each period, for Urungkan | Only the magang Urungkan (Mulai, Kembali, Berhenti) would read it. Pindah adds a place and a laporan for a student already back adds only the file, so neither begins a period. `wisuda_records.lulus_via` already names the step behind a Lulus, and Urungkan lanjut program has to find the kelas the entry left, which no period records. It would also need a backfill worked out by the same reasoning it replaces. Weighed in the 2026-11-19 architecture review. |
