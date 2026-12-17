import type { MiddlewareHandler } from 'hono'
import { AppError } from './errors.ts'

/**
 * Past what the server can do, requests used to queue without end: memory grew to 2.4 GB, the health check passed 5 s, and
 * the API kept working for callers who had given up (load test 2026-12-17). Now an overloaded API says so at once.
 * The sign is the database pool: queries waiting for a connection on every sample for STANDING_MS. One page sending a
 * dozen requests at once fills the line for a few milliseconds; a line that never empties for two seconds is overload.
 */
export const STANDING_MS = 2000
// Read by the web as any API error: the message, with the request's code (academic-web src/lib/api/client.ts)
export const serverBusy = () => new AppError(503, 'SERVER_BUSY', 'Server sedang sibuk. Coba lagi dalam beberapa detik.')

let since: number | null = null
let standingMs = Infinity

/**
 * Samples `waiting` (the pool's queries waiting for a connection) every `everyMs`. src/index.ts starts it with the server,
 * so the tests and dev tools, which build the app without it, never turn a request away. Returns a stop function.
 */
export function watchPool(waiting: () => number, opts: { standingMs: number; everyMs: number } = { standingMs: STANDING_MS, everyMs: 100 }): () => void {
  standingMs = opts.standingMs
  const timer = setInterval(() => {
    if (waiting() > 0) since ??= Date.now()
    else since = null
  }, opts.everyMs)
  timer.unref()
  return () => {
    clearInterval(timer)
    since = null
    standingMs = Infinity
  }
}

const overloaded = () => since !== null && Date.now() - since >= standingMs

/** Answers 503 SERVER_BUSY before any work while the pool's line stands; the health check always goes through */
export const shedLoad: MiddlewareHandler = async (c, next) => {
  if (overloaded() && c.req.path !== '/api/health') throw serverBusy()
  await next()
}
