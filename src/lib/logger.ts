import { join } from 'node:path'
import pino from 'pino'
import { DrizzleQueryError } from 'drizzle-orm'
import type { Context, MiddlewareHandler } from 'hono'
import type { RequestIdVariables } from 'hono/request-id'
import { env } from '../env.ts'
import type { AppEnv } from '../types.ts'

type Raw = Error & { code?: unknown; constraint_name?: unknown; table_name?: unknown }

// Keep only fields that can't hold personal data. DrizzleQueryError's message, query and params carry
// SQL values, and postgres' `detail` holds the conflicting values, so those are dropped.
export function safeError(err: unknown) {
  if (err instanceof DrizzleQueryError && !err.cause) return { name: err.name, message: err.message.split('\nparams:')[0] }
  const e = (err instanceof DrizzleQueryError ? err.cause : err) as Raw
  if (!(e instanceof Error)) return { name: 'NonError', message: 'non-error thrown' }
  // Postgres data exceptions (SQLSTATE 22xxx) quote the offending input, e.g. invalid input syntax for type uuid: "..."
  const mask = (s?: string) => (typeof e.code === 'string' && e.code.startsWith('22') ? s?.replace(/"[^"]*"/g, '"?"') : s)
  return { name: e.name, message: mask(e.message), code: e.code, constraint: e.constraint_name, table: e.table_name, stack: mask(e.stack) }
}

// One file per UTC day, the newest 14 kept (removeOtherLogFiles, so files from before a restart count too).
// The size cap stops a log storm from filling the disk the database shares.
export const logFileTargets = (dir: string): pino.TransportTargetOptions[] =>
  (['info', 'error'] as const).map((level) => ({
    target: 'pino-roll',
    level,
    options: { file: join(dir, level), frequency: 'daily', dateFormat: 'yyyy-MM-dd', size: '20m', mkdir: true, limit: { count: 14, removeOtherLogFiles: true } },
  }))

// stdout always, so Coolify's Logs tab keeps working; with LOG_DIR, the daily files as well
const defaultDestination = () =>
  env.LOG_DIR
    ? pino.transport({ targets: [{ target: 'pino/file', level: env.LOG_LEVEL, options: { destination: 1 } }, ...logFileTargets(env.LOG_DIR)] })
    : undefined

export function createLogger(destination: pino.DestinationStream | undefined = defaultDestination()): pino.Logger {
  return pino(
    {
      level: env.LOG_LEVEL,
      serializers: { err: safeError },
      redact: ['req.headers.cookie', '*.password', '*.currentPassword', '*.newPassword', '*.temporaryPassword', '*.token'],
    },
    destination,
  )
}

export const logger = createLogger()

// requestId() from hono/request-id sets this variable; AppEnv doesn't declare it
export const getRequestId = (c: Context): string => (c as Context<{ Variables: RequestIdVariables }>).get('requestId')

export const accessLog: MiddlewareHandler<AppEnv> = async (c, next) => {
  const start = performance.now()
  await next()
  logger.info(
    {
      requestId: getRequestId(c),
      userId: c.get('user')?.id,
      method: c.req.method,
      path: c.req.path, // never the query string
      status: c.res.status,
      ms: Math.round(performance.now() - start),
    },
    'request',
  )
}
