// What of a log line may leave the server for Sentry (security review 2026-12-17). Kept apart from logger.ts, so the
// Sentry setup (instrument.ts, loaded before anything else) can use it without loading pino.

/** The line values that become Sentry tags on an error line's issue */
export const TAGS = ['requestId', 'job', 'runId', 'route', 'step'] as const

// Numbers and booleans go, and text only under a name that holds an id or a code. Anything else (an email, a name, a
// NIM a later line might add) stays in the server's log, so nobody has to remember the rule when writing a new line.
const SENT_TEXT = /^(code|service|reason|signal)$|Id$/
export const sendable = (k: string, v: unknown): boolean => typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && SENT_TEXT.test(k))

// A line in Sentry Logs also keeps what every line has: its request or job, the access line's method, path (ids only,
// never the query string) and route, the message, the error (already through safeError) and Sentry's own attributes
const LOG_KEPT = new Set<string>(['msg', 'err', 'method', 'path', 'route', 'userId', 'traceId', ...TAGS])
const LOG_OWN = /^(sentry|pino|server)\./

/** Sentry's beforeSendLog: drops the line's other values */
export function scrubLog<T extends { attributes?: Record<string, unknown> }>(log: T): T {
  if (log.attributes) log.attributes = Object.fromEntries(Object.entries(log.attributes).filter(([k, v]) => LOG_KEPT.has(k) || LOG_OWN.test(k) || sendable(k, v)))
  return log
}
