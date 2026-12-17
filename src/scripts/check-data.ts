// The nightly data check (deploy/README.md, Nightly data check): the mahasiswa flow's rules, read-only on the live
// database. In the API container: node --import ./src/instrument.ts src/scripts/check-data.ts
import * as Sentry from '@sentry/node'
import { sql } from 'drizzle-orm'
import type { db as Db } from '../db/client.ts'
import { RULES, checkData } from '../db/invariants.ts'
import type { Rule, RuleResult } from '../db/invariants.ts'

// A broken rule is reported by name and count only (no student data leaves the server) and fails the run, so Coolify's
// "Scheduled task failure" fires too
export async function runCheck(db: typeof Db, report: (message: string) => void, rules: Rule[] = RULES): Promise<{ exitCode: number; results: RuleResult[] }> {
  const results = await db.transaction(async (tx) => {
    await tx.execute(sql`set transaction read only`)
    return checkData(tx, rules)
  })
  const broken = results.filter((r) => r.status === 'broken')
  if (broken.length) report(`Nightly data check: ${broken.length} rule(s) broken: ${broken.map((r) => `${r.name} (${r.count})`).join('; ')}`)
  return { exitCode: broken.length ? 1 : 0, results }
}

if (import.meta.main) {
  const { db } = await import('../db/client.ts')
  const { logger, withLogContext } = await import('../lib/logger.ts')
  let exitCode = 1
  // Sentry Crons: a night with no check-in, or a run that throws, raises an issue, which a broken rule's message alone
  // can't. The schedule must match the Coolify task's frequency (deploy/README.md, Nightly data check).
  const monitored = () =>
    Sentry.withMonitor('pemeriksaan-data', async () => {
      const run = await runCheck(db, (message) => Sentry.captureMessage(message, 'error'))
      // The run's own log, for whoever looks into it: up to three offending rows per broken rule. Plain stdout on
      // purpose, so the rows stay in Coolify and never reach Sentry Logs
      for (const r of run.results) console.log(JSON.stringify({ rule: r.name, status: r.status, count: r.count, ...(r.sample.length ? { sample: r.sample } : {}) }))
      return run.exitCode
    }, { schedule: { type: 'crontab', value: '0 19 * * *' }, timezone: 'UTC', checkinMargin: 30, maxRuntime: 10 })
  // job and runId on its log lines and Sentry events, as the API's own jobs have (lib/jobs.ts)
  await withLogContext({ job: 'check-data', runId: crypto.randomUUID().slice(0, 8) }, async () => {
    try {
      exitCode = await monitored()
    } catch (err) {
      // An error line is a Sentry issue too, sent through safeError: a query's error can quote the values it read
      logger.error({ err }, 'nightly data check failed')
    } finally {
      await Sentry.flush(5000)
      await db.$client.end()
    }
  })
  process.exit(exitCode)
}
