import { serve } from '@hono/node-server'
import { createApp } from './app.ts'
import { env } from './env.ts'
import { getMailer } from './lib/gmail.ts'
import { driveConfigured, getDrive } from './lib/google-drive.ts'
import { runJob } from './lib/jobs.ts'
import { logger } from './lib/logger.ts'
import { watchPool } from './lib/overload.ts'
import { db } from './db/client.ts'
import { syncKasir } from './modules/kasir/service.ts'
import { deleteExpiredSessions } from './modules/auth/sessions.ts'

const server = serve({ fetch: createApp().fetch, port: env.PORT, hostname: env.LISTEN_HOST }, (info) =>
  logger.info({ port: info.port, version: env.APP_VERSION }, 'API listening'),
)

// Turns requests away with 503 while the database pool's line stands (lib/overload.ts)
watchPool(() => db.$client.stats.waiting)

// docker stop sends SIGTERM; finish in-flight requests before exiting
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    logger.info({ signal }, 'API stopping')
    server.close(() => process.exit(0))
  })
}

// Each timer below is a job (lib/jobs.ts): its own trace in Sentry, and `job` and `runId` on its log lines.

// Clear out expired sessions at startup and every 6 hours, here rather than in cron so no server setup can miss it
const sweepSessions = () =>
  runJob('sessions-cleanup', async () => {
    logger.info({ deleted: await deleteExpiredSessions() }, 'expired sessions deleted')
  })
// Same timer, the laporan Drive's sign-in: Google drops one unused for six months, and a dead one reaches Sentry
// here within hours instead of at the next upload (the Drive client logs a refusal as an error)
const checkDrive = () =>
  driveConfigured(env)
    ? runJob('drive-check', () => getDrive().ping().catch((err: unknown) => logger.warn({ err }, 'google drive sign-in check failed')))
    : undefined
// And the Gmail sign-in, for the same reasons: new employees are rare, so a send alone could leave it unused for months
const checkMail = () => {
  const mailer = getMailer()
  return mailer ? runJob('gmail-check', () => mailer.ping().catch((err: unknown) => logger.warn({ err }, 'gmail sign-in check failed'))) : undefined
}
const everySixHours = () => {
  void sweepSessions()
  void checkDrive()
  void checkMail()
}
everySixHours()
setInterval(everySixHours, 6 * 3600_000).unref()

// Kasir's figures drift all day as payments come in, so copy them at startup and every 15 minutes (syncKasir never throws)
const kasirJob = () => runJob('kasir-sync', syncKasir)
void kasirJob()
setInterval(() => void kasirJob(), 15 * 60_000).unref()
