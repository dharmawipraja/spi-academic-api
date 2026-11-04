import pino from 'pino'
import type { Context, MiddlewareHandler } from 'hono'
import type { RequestIdVariables } from 'hono/request-id'
import { env } from '../env.ts'
import type { AppEnv } from '../types.ts'

export function createLogger(destination?: pino.DestinationStream): pino.Logger {
  return pino(
    {
      level: env.LOG_LEVEL,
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
