import { z } from 'zod'

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  // Migrations and dev tools only; the API container never gets it
  DATABASE_OWNER_URL: z.string().optional().transform((v) => v || undefined),
  // Set by the deploy from the deployed commits; /api/health reports it
  APP_VERSION: z.string().min(1).default('dev'),
  // Compared byte-for-byte with the Origin header, so a trailing slash or path would block every write
  APP_ORIGIN: z.string().refine((v) => URL.canParse(v) && new URL(v).origin === v, 'must be a bare origin like https://siakad.example.id'),
  UPLOAD_DIR: z.string().min(1).default('./uploads'),
  PORT: z.coerce.number().int().positive().default(3000),
  COOKIE_SECURE: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  SESSION_TTL_DAYS: z.coerce.number().int().positive().default(7),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  SENTRY_DSN: z.string().optional().transform((v) => v || undefined),
  SENTRY_ENVIRONMENT: z.string().min(1).default('production'),
})

const parsed = schema.safeParse(process.env)
if (!parsed.success) {
  console.error('Invalid environment variables:')
  for (const issue of parsed.error.issues) console.error(`  ${issue.path.join('.')}: ${issue.message}`)
  process.exit(1)
}

export const env = parsed.data
