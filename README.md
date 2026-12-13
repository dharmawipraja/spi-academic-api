# academic-api

The backend for the SPI Bali campus system. It's a Hono app on Node 24 with PostgreSQL 18 through Drizzle. The web app lives next door in `../academic-web`.

Scope right now is the academic module: users and roles, employees, jurusan, courses, curriculum packages, semesters, cohorts (kelas), class offerings with weekly schedules, fixed KRS, the student database (Database Mahasiswa) and the audit log. Finance and PMB are on hold.

Read [`ARCHITECTURE.md`](ARCHITECTURE.md) before changing anything. It's the rulebook for this repo: allowed libraries, layout, conventions, security and testing rules. `academic-web` has its own, and the rules both repos share are copied into both.

## Requirements

- Node.js 24. The API runs `.ts` files directly through type stripping, so there's no build step.
- pnpm 12 (`corepack enable` picks up the version pinned in `package.json`)
- Docker, for the dev database

## Getting started

```bash
docker compose up -d          # Postgres 18 with two databases: academic_dev and academic_test
cp .env.example .env
pnpm install
pnpm db:migrate               # migrations, the API's own database role, and reference data (jurusan)
pnpm seed:admin --email you@example.com --name "Admin Sistem"
pnpm dev                      # http://localhost:3000/api
```

`seed:admin` prints a temporary password once. You'll be asked to change it on first login. It works for 7 days; run the same command again to get a new one for that Admin Sistem.

The API logs in to Postgres as `academic_app` (`DATABASE_URL`). That role can read and write rows, but it can't change tables or rewrite the audit log. Migrations, `seed:demo` and the tests' table cleanup use the owner, `academic` (`DATABASE_OWNER_URL`). `pnpm db:migrate` creates `academic_app` and keeps its grants and password in step with `DATABASE_URL`.

`APP_ORIGIN` in `.env` has to match the address the web app runs on (`http://localhost:5173` by default). If Vite ends up on another port, change it and restart the API. Otherwise every save fails with a 403 from the origin check.

## Demo data

```bash
pnpm seed:demo            # about 140 made-up students and 5 dosen on @demo.local emails, plus 10 partners (mitra)
pnpm seed:demo --reset    # remove them again
pnpm seed:kelas           # after seed:demo: courses, curriculum, this semester (made active) and its kelas kuliah with dosen and a clash-free weekly schedule
```

It refuses to run with `NODE_ENV=production` or when the database already holds real students. Demo students sign in with their NIM. Set `DEMO_STUDENT_PASSWORD` in `.env` and every demo student gets that password, already changed, so it stays the same across reseeds and doesn't expire. Without it they share one random temporary password that is never printed. Demo dosen always get the random one.

## Scripts

| Script | What it does |
|---|---|
| `pnpm dev` | API with watch mode and pretty logs |
| `pnpm test` | Vitest, test files side by side, each worker on its own copy of `academic_test` (needs Docker running) |
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm check` | `pnpm check:except-oracles`, then `pnpm test:oracles`. The release runs both, as two CI jobs side by side |
| `pnpm check:except-oracles` | The shared-rules check, typecheck, tests and `pnpm audit --prod --audit-level high` |
| `pnpm db:generate` | Generate a migration after a schema change |
| `pnpm db:migrate` | Apply migrations, set up the `academic_app` role, and seed reference data |
| `pnpm seed:admin` | Create an Admin Sistem account |
| `pnpm seed:demo` | Fill the dev database with demo students, dosen and partners (`--reset` removes them) |
| `pnpm seed:kelas` | Add demo courses, curriculum, the current semester and its scheduled kelas kuliah (run after `seed:demo`) |
| `pnpm openapi:export` | Write `openapi.json` |

A task is done when `pnpm test` and `pnpm typecheck` both pass.

## The API contract

Every route is declared with `@hono/zod-openapi`, and `openapi.json` is committed. After changing a route:

1. `pnpm openapi:export` here, and commit `openapi.json`. A test fails if it's stale.
2. `pnpm gen:api` in `../academic-web` to refresh the web client's types.

## Layout

```
src/
  app.ts, index.ts, env.ts      app setup, server entry, env parsing
  instrument.ts                 Sentry, loaded before the app
  db/                           client, migrate, reference data seed
  lib/                          shared helpers with no business rules
  modules/<module>/             schema.ts, service.ts, routes.ts per module
  scripts/                      seed-admin, seed-demo, export-openapi
test/                           one file per module, against a real database
drizzle/                        generated migrations
deploy/                         production compose, Caddy, deploy and backup scripts
```

## Deploying

Production is Postgres, the API and Caddy in one Docker Compose stack on a single VPS. Setup, backups, monitoring and restore steps are in [`deploy/README.md`](deploy/README.md).
