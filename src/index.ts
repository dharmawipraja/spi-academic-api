import { serve } from '@hono/node-server'
import { createApp } from './app.ts'
import { env } from './env.ts'
import { getMailer } from './lib/gmail.ts'
import { driveConfigured, getDrive } from './lib/google-drive.ts'
import { logger } from './lib/logger.ts'
import { syncKasir } from './modules/kasir/service.ts'
import { deleteExpiredSessions } from './modules/auth/sessions.ts'

const server = serve({ fetch: createApp().fetch, port: env.PORT, hostname: env.LISTEN_HOST }, (info) => logger.info({ port: info.port }, 'API listening'))

// docker stop sends SIGTERM; finish in-flight requests before exiting
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => server.close(() => process.exit(0)))
}

// Clear out expired sessions at startup and every 6 hours, here rather than in cron so no server setup can miss it
const sweepSessions = () =>
  deleteExpiredSessions()
    .then((deleted) => logger.info({ deleted }, 'expired sessions deleted'))
    .catch((err) => logger.error({ err }, 'expired session cleanup failed'))
// Same timer, the laporan Drive's sign-in: Google drops one unused for six months, and a dead one reaches Sentry
// here within hours instead of at the next upload
const checkDrive = () =>
  driveConfigured(env)
    ? getDrive().ping().catch((err) => logger.warn({ err }, 'google drive sign-in check failed'))
    : undefined
// And the Gmail sign-in, for the same reasons: new employees are rare, so a send alone could leave it unused for months
const checkMail = () => getMailer()?.ping().catch((err) => logger.warn({ err }, 'gmail sign-in check failed'))
const everySixHours = () => {
  void sweepSessions()
  void checkDrive()
  void checkMail()
}
everySixHours()
setInterval(everySixHours, 6 * 3600_000).unref()

// Kasir's figures drift all day as payments come in, so copy them at startup and every 15 minutes (syncKasir never throws)
void syncKasir()
setInterval(() => void syncKasir(), 15 * 60_000).unref()
