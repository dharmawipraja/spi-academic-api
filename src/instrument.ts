import * as Sentry from '@sentry/node'
import { env } from './env.ts'
import { scrubLog } from './lib/sentry-fields.ts'

export function scrubEvent<T extends Pick<Sentry.Event, 'request' | 'extra' | 'exception'>>(event: T): T {
  delete event.extra
  // backstop: DrizzleQueryError messages end with "params: <values>"
  for (const ex of event.exception?.values ?? []) {
    if (ex.value) ex.value = ex.value.split('\nparams:')[0]
  }
  if (event.request) {
    delete event.request.data
    delete event.request.cookies
    delete event.request.query_string
    const ua = event.request.headers?.['user-agent']
    event.request.headers = ua === undefined ? {} : { 'user-agent': ua }
  }
  return event
}

// A traced request's span lists every request header: here that would be Caddy's X-Proxy-Secret and the visitor's
// address. beforeSend never sees spans, so they get the same treatment here.
const SPAN_DROP = [/^http\.(request|response)\.header\.(?!user-agent$)/, /^(client|network\.peer|source)\.address$/, /^url\.query$/, /^user\./]
export function scrubSpan<T extends { attributes: Record<string, unknown> }>(span: T): T {
  for (const key of Object.keys(span.attributes)) {
    if (SPAN_DROP.some((re) => re.test(key))) delete span.attributes[key]
  }
  return span
}

/** The API's Sentry settings, apart so a test can run them with a transport that records instead of sending */
export const sentryOptions = (dsn: string): Sentry.NodeOptions => ({
  dsn,
  environment: env.SENTRY_ENVIRONMENT,
  // The deployed commit, as /api/health shows it, so an issue says which release it started in
  release: env.APP_VERSION,
  // Sentry 11 replaced sendDefaultPii with dataCollection; switch off everything that can carry personal data
  dataCollection: { userInfo: false, cookies: false, httpBodies: [], urlQueryParams: false, stackFrameVariables: false, databaseQueryData: false },
  // Every request is traced (traffic is small) except the health check, which Docker and the uptime check call all day
  tracesSampler: ({ normalizedRequest }) => (normalizedRequest?.url?.split('?')[0]?.endsWith('/api/health') ? 0 : 1),
  integrations: (defaults) => [
    // Dedupe drops an error the same as the one before it, so a user who retries after a 500 would read out a code
    // with no issue behind it. Each error line is sent once (reportLine), so there is nothing for it to catch.
    ...defaults.filter((i) => i.name !== 'Hono' && i.name !== 'Dedupe'),
    // Names each trace by its route and times the middleware. Reporting errors stays with the logger: an error line
    // becomes an issue through safeError (reportLine in lib/logger.ts). Hono's own would send each 500 raw.
    Sentry.honoIntegration({ shouldHandleError: () => false }),
    // Every log line from info up goes to Sentry Logs, after the serializers and redact, each with its requestId or job
    // and joined to its trace, so a trace shows the whole request or job run. The health check writes none.
    Sentry.pinoIntegration({ log: { levels: ['info', 'warn', 'error', 'fatal'] } }),
  ],
  beforeSend: scrubEvent,
  beforeSendLog: scrubLog,
  beforeSendSpan: scrubSpan,
})

if (env.SENTRY_DSN) Sentry.init(sentryOptions(env.SENTRY_DSN))
