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
  const e = (err instanceof DrizzleQueryError && err.cause ? err.cause : err) as Raw
  if (!(e instanceof Error)) return { message: 'non-error thrown' }
  return { name: e.name, message: e.message, code: e.code, constraint: e.constraint_name, table: e.table_name, stack: e.stack }
}

export function createLogger(destination?: pino.DestinationStream): pino.Logger {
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
