import { z } from 'zod'

export const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  // Migrations and dev tools only; the API container never gets it
  DATABASE_OWNER_URL: z.string().optional().transform((v) => v || undefined),
  // Set by the deploy from the deployed commits; /api/health reports it
  APP_VERSION: z.string().min(1).default('dev'),
  // Compared byte-for-byte with the Origin header, so a trailing slash or path would block every write
  APP_ORIGIN: z.string().refine((v) => URL.canParse(v) && new URL(v).origin === v, 'must be a bare origin like https://siakad.example.id'),
  UPLOAD_DIR: z.string().min(1).default('./uploads'),
  PORT: z.coerce.number().int().positive().default(3000),
  // Unset listens on every interface, which the container needs; dev and the practice copy set 127.0.0.1
  LISTEN_HOST: z.string().optional().transform((v) => v || undefined),
  COOKIE_SECURE: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  SESSION_TTL_DAYS: z.coerce.number().int().positive().default(7),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // Unset: stdout only. Set: also daily info and error files there (src/lib/logger.ts)
  LOG_DIR: z.string().optional().transform((v) => v || undefined),
  SENTRY_DSN: z.string().optional().transform((v) => v || undefined),
  SENTRY_ENVIRONMENT: z.string().min(1).default('production'),
  // Google Drive for the laporan akhir (see deploy/README.md, Google Drive). Empty: uploads say Drive isn't set up.
  GOOGLE_CLIENT_ID: z.string().optional().transform((v) => v || undefined),
  GOOGLE_CLIENT_SECRET: z.string().optional().transform((v) => v || undefined),
  GOOGLE_REFRESH_TOKEN: z.string().optional().transform((v) => v || undefined),
  // From `pnpm gmail:auth`, signed in as SPI's Gmail; unset means no email goes out
  GMAIL_REFRESH_TOKEN: z.string().optional().transform((v) => v || undefined),
  // Kasir SPI's api_akademik.php (student payment figures). Set both or neither; neither means no sync. Plain http only for a local fake.
  KASIR_URL: z
    .string()
    .optional()
    .transform((v) => v || undefined)
    .refine((v) => v === undefined || (URL.canParse(v) && (new URL(v).protocol === 'https:' || ['localhost', '127.0.0.1'].includes(new URL(v).hostname))), 'must be an https URL (http only for localhost)'),
  KASIR_API_KEY: z
    .string()
    .optional()
    .transform((v) => v || undefined)
    // The only key api_akademik.php accepts
    .refine((v) => v === undefined || /^[0-9a-f]{64}$/.test(v), 'must be 64 lowercase hex characters (openssl rand -hex 32)'),
  GOOGLE_DRIVE_FOLDER: z.string().min(1).default('Akademik/Laporan-Mahasiswa'),
  // The partners' MoU documents, kept apart from the laporan
  GOOGLE_DRIVE_MOU_FOLDER: z.string().min(1).default('Akademik/MoU-Mitra'),
  // Shared with the web container's Caddy; only requests carrying it may set the client address (src/lib/request.ts)
  PROXY_SECRET: z
    .string()
    .optional()
    .transform((v) => v || undefined)
    .refine((v) => v === undefined || v.length >= 32, 'must be at least 32 characters (openssl rand -hex 32)'),
}).superRefine((e, ctx) => {
  // Half a kasir config would quietly sync nothing
  if (!e.KASIR_URL !== !e.KASIR_API_KEY) {
    const [missing, set] = e.KASIR_URL ? ['KASIR_API_KEY', 'KASIR_URL'] : ['KASIR_URL', 'KASIR_API_KEY']
    ctx.addIssue({ code: 'custom', path: [missing], message: `must be set with ${set} (set both or neither)` })
  }
})

const parsed = envSchema.safeParse(process.env)
if (!parsed.success) {
  console.error('Invalid environment variables:')
  for (const issue of parsed.error.issues) console.error(`  ${issue.path.join('.')}: ${issue.message}`)
  process.exit(1)
}

export const env = parsed.data
