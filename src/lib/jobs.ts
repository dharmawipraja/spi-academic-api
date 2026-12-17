import { randomUUID } from 'node:crypto'
import * as Sentry from '@sentry/node'
import { logger, withLogContext } from './logger.ts'

/**
 * Runs one background job (a timer in index.ts, or the nightly data check) the way a request runs: its own trace in
 * Sentry named after the job, with its database queries and calls out as spans, and `job` and `runId` on every log
 * line and Sentry event it writes. It ends with one line, `job done` or `job failed`, with how long it took.
 * A job that throws is logged as an error (so it is a Sentry issue too) and gives undefined; it never throws.
 */
export function runJob<T>(job: string, fn: () => Promise<T>): Promise<T | undefined> {
  const runId = randomUUID().slice(0, 8)
  return Sentry.withIsolationScope((scope) => {
    scope.setTag('job', job)
    return Sentry.startNewTrace(() =>
      Sentry.startSpan({ name: job, op: 'job', forceTransaction: true, attributes: { run_id: runId } }, (span) =>
        withLogContext({ job, runId }, async () => {
          const start = performance.now()
          try {
            const result = await fn()
            logger.info({ ms: Math.round(performance.now() - start) }, 'job done')
            return result
          } catch (err) {
            span.setStatus({ code: 2, message: 'internal_error' })
            logger.error({ err, ms: Math.round(performance.now() - start) }, 'job failed')
            return undefined
          }
        }),
      ),
    )
  })
}
