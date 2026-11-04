import type { MiddlewareHandler } from 'hono'
import { env } from '../env.ts'
import { AppError } from './errors.ts'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

// Hono's csrf() only checks form content types; the spec wants every state-changing request checked.
// No Origin header (curl, scripts) passes, since browsers always send one on cross-site writes.
export const originCheck: MiddlewareHandler = async (c, next) => {
  const origin = c.req.header('origin')
  if (!SAFE_METHODS.has(c.req.method) && origin !== undefined && origin !== env.APP_ORIGIN) {
    throw new AppError(403, 'BAD_ORIGIN', 'Asal permintaan tidak diizinkan')
  }
  await next()
}
