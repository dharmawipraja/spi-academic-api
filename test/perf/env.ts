// The performance runs' own databases and environment. Never .env: it holds the real Sentry DSN and Google tokens.
// The same local credentials as the tests (vitest.config.ts); only the database name differs, and it must end in _perf
// or _perf_base, so nothing here can reach the dev, test or practice databases, or anything that isn't this laptop.
import { spawnSync } from 'node:child_process'

const HOST = 'localhost:5432'
export const BASE = 'academic_perf_base'
export const RUN = 'academic_perf'
export const ownerUrl = (db: string) => `postgres://academic:academic@${HOST}/${db}`
export const appUrl = (db: string) => `postgres://academic_app:academic_app@${HOST}/${db}`

export function assertPerfDatabase(name: string): void {
  if (!/_perf(_base)?$/.test(name)) throw new Error(`Only a *_perf or *_perf_base database is used here, not ${name}`)
}

/** Everything the API reads from its environment, with every outside service left out */
export const perfEnv = (db: string, extra: Record<string, string> = {}): Record<string, string> => {
  assertPerfDatabase(db)
  return {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    TZ: 'UTC',
    NODE_ENV: 'development',
    DATABASE_URL: appUrl(db),
    DATABASE_OWNER_URL: ownerUrl(db),
    APP_ORIGIN: 'http://localhost:5173',
    UPLOAD_DIR: './.tmp/perf-uploads',
    COOKIE_SECURE: 'false',
    LOG_LEVEL: 'silent',
    SENTRY_DSN: '',
    GOOGLE_CLIENT_ID: '',
    GOOGLE_CLIENT_SECRET: '',
    GOOGLE_REFRESH_TOKEN: '',
    GMAIL_REFRESH_TOKEN: '',
    KASIR_URL: '',
    KASIR_API_KEY: '',
    ...extra,
  }
}

/** Runs a script of this folder in a child process on the given database; throws when it fails */
export function runOn(db: string, script: string, args: string[] = [], extra: Record<string, string> = {}): void {
  const child = spawnSync(process.execPath, [script, ...args], { stdio: 'inherit', env: perfEnv(db, extra) })
  if (child.status !== 0) throw new Error(`${script} ${args.join(' ')} failed (${child.status})`)
}
