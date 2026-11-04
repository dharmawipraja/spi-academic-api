import { serve } from '@hono/node-server'
import { createApp } from './app.ts'
import { env } from './env.ts'
import { logger } from './lib/logger.ts'

const server = serve({ fetch: createApp().fetch, port: env.PORT }, (info) => logger.info({ port: info.port }, 'API listening'))

// docker stop sends SIGTERM; finish in-flight requests before exiting
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => server.close(() => process.exit(0)))
}
