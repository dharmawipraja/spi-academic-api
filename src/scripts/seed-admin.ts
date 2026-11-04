import { parseArgs } from 'node:util'
import { z } from 'zod'
import { createUserAccount } from '../modules/users/service.ts'

export async function seedAdmin(input: { email: string; name: string }): Promise<{ temporaryPassword: string }> {
  const { temporaryPassword } = await createUserAccount({ ...input, roles: ['admin_sistem'] }, { id: null, ip: null })
  return { temporaryPassword }
}

if (import.meta.main) {
  const { db } = await import('../db/client.ts')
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
    const { temporaryPassword } = await seedAdmin({ email: values.email, name: values.name })
    console.log(`Admin Sistem dibuat: ${values.email}\nKata sandi sementara (hanya tampil sekali): ${temporaryPassword}`)
  } catch (err) {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  } finally {
    await db.$client.end()
  }
}
