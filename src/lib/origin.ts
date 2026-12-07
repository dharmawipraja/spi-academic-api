import type { MiddlewareHandler } from 'hono'
import { env } from '../env.ts'
import { AppError } from './errors.ts'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

// Hono's csrf() only checks form content types; the spec wants every state-changing request checked.
// No Origin header (curl, scripts) passes, since browsers always send one on cross-site writes.
// A GET can write too (a transkrip download gives a No Sertifikat), so a browser request another site started (a link, an
// image) is refused whatever its method: the app's own calls are same-origin, and a typed-in URL says `none`.
export const originCheck: MiddlewareHandler = async (c, next) => {
  const origin = c.req.header('origin')
  const site = c.req.header('sec-fetch-site')
  if ((!SAFE_METHODS.has(c.req.method) && origin !== undefined && origin !== env.APP_ORIGIN) || site === 'cross-site' || site === 'same-site') {
    throw new AppError(403, 'BAD_ORIGIN', 'Asal permintaan tidak diizinkan')
  }
  await next()
}
