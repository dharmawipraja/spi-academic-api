import * as Sentry from '@sentry/node'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from './schema.ts'
import { env } from '../env.ts'
import { queryCounter } from '../lib/query-count.ts'

// Sentry times each query inside a traced request (src/instrument.ts), with the SQL's placeholders and never its values.
// Without a DSN the wrapper does nothing. Each request's access line counts its queries (lib/query-count.ts).
const connect = (url: string, options?: postgres.Options<Record<string, never>>) =>
  drizzle(Sentry.instrumentPostgresJsSql(postgres(url, options)), { schema, casing: 'snake_case', logger: queryCounter })

// A stuck query or a transaction left open is cut off instead of holding a connection and its locks. No JIT: the
// per-student checks (the Nilai filter's courseGapsSql, the Excel exports) make the planner guess a cost in the millions
// for a few thousand rows, and compiling the plan then took 1.5 s of a 1.54 s query. No query here reads enough rows
// for JIT to pay off (endpoint timings, 2026-12-17).
export const db = connect(env.DATABASE_URL, { connection: { statement_timeout: 30_000, idle_in_transaction_session_timeout: 60_000, jit: 'off' } })

/** The owner role, for migrations and dev tools. The running API never gets this URL. */
export function connectOwner(): typeof db {
  if (!env.DATABASE_OWNER_URL) throw new Error('DATABASE_OWNER_URL is not set')
  return connect(env.DATABASE_OWNER_URL, { onnotice: () => {} })
}

// The db itself or a transaction handle
export type DbOrTx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0]
