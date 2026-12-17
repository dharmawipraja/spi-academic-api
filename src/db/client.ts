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

// A stuck query or a transaction left open is cut off instead of holding a connection and its locks
export const db = connect(env.DATABASE_URL, { connection: { statement_timeout: 30_000, idle_in_transaction_session_timeout: 60_000 } })

/** The owner role, for migrations and dev tools. The running API never gets this URL. */
export function connectOwner(): typeof db {
  if (!env.DATABASE_OWNER_URL) throw new Error('DATABASE_OWNER_URL is not set')
  return connect(env.DATABASE_OWNER_URL, { onnotice: () => {} })
}

// The db itself or a transaction handle
export type DbOrTx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0]
