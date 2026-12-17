import { AsyncLocalStorage } from 'node:async_hooks'
import { join } from 'node:path'
import * as Sentry from '@sentry/node'
import pino from 'pino'
import { DrizzleQueryError } from 'drizzle-orm'
import type { Context, MiddlewareHandler } from 'hono'
import type { RequestIdVariables } from 'hono/request-id'
import { routePath } from 'hono/route'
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

/** Who a log line belongs to: the request or the background job run it was written in, and the signed-in user */
export type LogContext = { requestId?: string; userId?: string; job?: string; runId?: string }
const context = new AsyncLocalStorage<LogContext>()
/** The context of the request or job running now; undefined outside one */
export const logContext = (): LogContext | undefined => context.getStore()
/** Runs fn with ctx on every log line and Sentry error written inside it, across awaits */
export const withLogContext = <T>(ctx: LogContext, fn: () => T): T => context.run(ctx, fn)

// Sentry's trace id, so a log line leads to its trace and a trace to its lines. None while Sentry is off.
const traceId = (): string | undefined => Sentry.getActiveSpan()?.spanContext().traceId

// The values of an error line that go to Sentry with it: numbers and booleans, and text only under a name that holds an
// id or a code. Anything else (an email, a name, a NIM a later line might add) stays in the log, which never leaves the
// server, so nobody has to remember the rule when writing a new line (security review 2026-12-17)
const SENT_TEXT = /^(code|service|reason)$|Id$/
const sendable = (k: string, v: unknown) => typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && SENT_TEXT.test(k))
const TAGS = ['requestId', 'job', 'runId', 'route', 'step'] as const

/**
 * An error or fatal line is something a person has to look at, so it also becomes a Sentry issue: the error through
 * safeError (never the raw one, whose message and params can hold personal data), else the line's message. Its request
 * or job, route and step are tags, the user is its id only, and its other plain values are the event's `log` context.
 * Anything that passes on its own is a warning, which reaches Sentry Logs but opens no issue.
 */
export function reportLine(args: unknown[]): void {
  const [first, second] = args
  const fields: Record<string, unknown> = first instanceof Error ? { err: first } : first !== null && typeof first === 'object' ? (first as Record<string, unknown>) : {}
  const message = typeof first === 'string' ? first : typeof second === 'string' ? second : 'error'
  const all: Record<string, unknown> = { ...context.getStore(), ...fields }
  const tags: Record<string, string> = {}
  for (const k of TAGS) if (typeof all[k] === 'string') tags[k] = all[k]
  const userId = typeof all.userId === 'string' ? all.userId : undefined
  const detail = Object.fromEntries(
    Object.entries(fields).filter(([k, v]) => k !== 'err' && k !== 'userId' && !(TAGS as readonly string[]).includes(k) && sendable(k, v)),
  )
  const hint = { ...(userId ? { user: { id: userId } } : {}), tags, contexts: { log: { message, ...detail } } }
  if (fields.err === undefined) {
    Sentry.captureMessage(message, { level: 'error', ...hint })
    return
  }
  const safe = safeError(fields.err)
  Sentry.captureException(Object.assign(new Error(safe.message), { name: safe.name, stack: safe.stack }), hint)
}

export function createLogger(destination: pino.DestinationStream | undefined = defaultDestination()): pino.Logger {
  return pino(
    {
      level: env.LOG_LEVEL,
      serializers: { err: safeError },
      redact: ['req.headers.cookie', '*.password', '*.currentPassword', '*.newPassword', '*.temporaryPassword', '*.token'],
      // Every line says which request or job run it belongs to, without each call passing it along
      mixin: () => {
        const id = traceId()
        return { ...context.getStore(), ...(id ? { traceId: id } : {}) }
      },
      hooks: {
        logMethod(args, method, level) {
          if (level >= 50) reportLine(args)
          return method.apply(this, args)
        },
      },
    },
    destination,
  )
}

export const logger = createLogger()

// requestId() from hono/request-id sets this variable; AppEnv doesn't declare it
export const getRequestId = (c: Context): string => (c as Context<{ Variables: RequestIdVariables }>).get('requestId')

/**
 * Gives the request its id and puts it on everything the request leads to: every log line (through the context above),
 * every Sentry event (a tag on the request's own scope) and its trace (an attribute on the root span, which the Traces
 * page can search). The answer carries it as X-Request-Id, which the web shows on a server error.
 */
export const requestContext: MiddlewareHandler<AppEnv> = (c, next) => {
  const requestId = getRequestId(c)
  c.header('X-Request-Id', requestId)
  Sentry.getIsolationScope().setTag('requestId', requestId)
  const span = Sentry.getActiveSpan()
  if (span) Sentry.getRootSpan(span).setAttribute('request_id', requestId)
  return withLogContext({ requestId }, next)
}

/** Records the signed-in user on the request's log lines and its Sentry events, by id only */
export function setLogUser(userId: string): void {
  const ctx = context.getStore()
  if (ctx) ctx.userId = userId
  Sentry.getIsolationScope().setUser({ id: userId })
}

// An error answer's code (never its message or details, which can name students); every error answer has the same shape
async function errorCode(res: Response): Promise<string | undefined> {
  if (!res.headers.get('content-type')?.includes('application/json')) return undefined
  const body = (await res.clone().json().catch(() => null)) as { error?: { code?: unknown } } | null
  return typeof body?.error?.code === 'string' ? body.error.code : undefined
}

export const accessLog: MiddlewareHandler<AppEnv> = async (c, next) => {
  const start = performance.now()
  await next()
  const ms = Math.round(performance.now() - start)
  // Docker asks every 30 seconds: a healthy answer is no news, a failing one still gets its line
  if (c.req.path === '/api/health' && c.res.status < 400) return
  const code = c.res.status >= 400 ? await errorCode(c.res) : undefined
  logger.info(
    {
      requestId: getRequestId(c),
      // the session's user, or the one a login just signed in
      userId: c.get('user')?.id ?? context.getStore()?.userId,
      method: c.req.method,
      path: c.req.path, // never the query string
      route: routePath(c, -1),
      status: c.res.status,
      ...(code ? { code } : {}),
      ms,
    },
    'request',
  )
}
