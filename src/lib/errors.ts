import * as Sentry from '@sentry/node'
import { OpenAPIHono, z } from '@hono/zod-openapi'
import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { pgError } from '../db/errors.ts'
import { getRequestId, logger, safeError } from './logger.ts'
import type { AppEnv } from '../types.ts'

export class AppError extends Error {
  status: ContentfulStatusCode
  code: string
  details?: unknown

  constructor(status: ContentfulStatusCode, code: string, message: string, details?: unknown) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

export const ErrorSchema = z
  .object({
    error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }),
  })
  .openapi('Error')

export function createRouter() {
  return new OpenAPIHono<AppEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json(
          { error: { code: 'VALIDATION_ERROR', message: 'Data tidak valid', details: result.error.issues } },
          422,
        )
      }
    },
  })
}

export function handleError(err: Error, c: Context<AppEnv>) {
  if (err instanceof AppError) {
    return c.json(
      { error: { code: err.code, message: err.message, ...(err.details === undefined ? {} : { details: err.details }) } },
      err.status,
    )
  }
  const requestId = getRequestId(c)
  // Malformed input (bad JSON, wrong Content-Type) is the client's fault, not a server error
  if (err instanceof HTTPException && err.status < 500) {
    logger.warn({ status: err.status, requestId }, 'bad request')
    const code = err.status === 415 ? 'UNSUPPORTED_MEDIA_TYPE' : 'BAD_REQUEST'
    return c.json({ error: { code, message: 'Permintaan tidak valid' } }, err.status as ContentfulStatusCode)
  }
  // Postgres refused a parameter the client sent, so it's bad input, not a 500: 22021 a NUL byte in text, 22007 and
  // 22008 a date it can't store (year 0)
  const code = pgError(err).code
  if (code === '22021' || code === '22007' || code === '22008') {
    logger.warn({ code, requestId }, 'input Postgres cannot store')
    return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Data tidak valid' } }, 422)
  }
  logger.error({ err, requestId }, 'unhandled error')
  const userId = c.get('user')?.id
  const safe = safeError(err)
  const reported = Object.assign(new Error(safe.message), { name: safe.name, stack: safe.stack })
  Sentry.captureException(reported, {
    ...(userId ? { user: { id: userId } } : {}),
    tags: { requestId, route: c.req.routePath },
  })
  return c.json({ error: { code: 'INTERNAL_ERROR', message: 'Terjadi kesalahan pada server' } }, 500)
}
