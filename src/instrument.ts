import * as Sentry from '@sentry/node'
import { env } from './env.ts'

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

if (env.SENTRY_DSN) {
  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT,
    // The deployed commit, as /api/health shows it, so an issue says which release it started in
    release: env.APP_VERSION,
    // Sentry 11 replaced sendDefaultPii with dataCollection; switch off everything that can carry personal data
    dataCollection: { userInfo: false, cookies: false, httpBodies: [], urlQueryParams: false, stackFrameVariables: false, databaseQueryData: false },
    // Every request is traced (traffic is small) except the health check, which Docker and the uptime check call all day
    tracesSampler: ({ normalizedRequest }) => (normalizedRequest?.url?.split('?')[0]?.endsWith('/api/health') ? 0 : 1),
    integrations: (defaults) => [
      ...defaults.filter((i) => i.name !== 'Hono'),
      // Names each trace by its route and times the middleware. Reporting errors stays with handleError (lib/errors.ts),
      // which sends a cleaned copy; Hono's own would send each 500 raw.
      Sentry.honoIntegration({ shouldHandleError: () => false }),
      // Warnings and errors only: the info level is one access line per request
      Sentry.pinoIntegration({ log: { levels: ['warn', 'error', 'fatal'] } }),
    ],
    beforeSend: scrubEvent,
    beforeSendSpan: scrubSpan,
  })
}
