import { parseArgs } from 'node:util'
import { z } from 'zod'
import { and, eq } from 'drizzle-orm'
import { db } from '../db/client.ts'
import { userRoles, users } from '../modules/auth/schema.ts'
import { normalizeEmail } from '../modules/auth/identifier.ts'
import { createUserAccount, resetUserPassword } from '../modules/users/service.ts'

/**
 * Makes the Admin Sistem account, or for an existing Admin Sistem with that email gives a new temporary password (its
 * 7 days start now, sessions end): the way back in when the only admin's temporary password ran out. Any other account
 * with the email is refused (EMAIL_TAKEN), so the script never makes someone an admin.
 */
export async function seedAdmin(input: { email: string; name: string }): Promise<{ temporaryPassword: string; reset: boolean }> {
  const [admin] = await db.select({ id: users.id }).from(users).innerJoin(userRoles, and(eq(userRoles.userId, users.id), eq(userRoles.role, 'admin_sistem')))
    .where(eq(users.email, normalizeEmail(input.email)))
  if (admin) return { ...(await resetUserPassword(admin.id, {}, { id: null, ip: null })), reset: true }
  const { temporaryPassword } = await createUserAccount({ ...input, roles: ['admin_sistem'] }, { id: null, ip: null })
  return { temporaryPassword, reset: false }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { email: { type: 'string' }, name: { type: 'string' } } })
  if (!values.email || !values.name) {
    console.error('Penggunaan: pnpm seed:admin --email <email> --name "<nama>"')
    process.exit(1)
  }
  // The HTTP routes validate email with Zod; this CLI bypasses them, and a typo here creates an admin nobody can log in as
  if (!z.email().safeParse(values.email.trim()).success) {
    console.error(`Email tidak valid: ${values.email}`)
    process.exit(1)
  }
  try {
    const { temporaryPassword, reset } = await seedAdmin({ email: values.email, name: values.name })
    console.log(`${reset ? 'Kata sandi Admin Sistem direset' : 'Admin Sistem dibuat'}: ${values.email}\nKata sandi sementara (hanya tampil sekali): ${temporaryPassword}`)
  } catch (err) {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  } finally {
    await db.$client.end()
  }
}
