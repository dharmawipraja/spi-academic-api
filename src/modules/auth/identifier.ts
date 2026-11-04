import { eq } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { users } from './schema.ts'

export const normalizeEmail = (email: string): string => email.trim().toLowerCase()

// Phase 2 adds the NIM branch for identifiers without '@'
export async function findUserForLogin(identifier: string) {
  const [user] = await db
    .select({ id: users.id, passwordHash: users.passwordHash, isActive: users.isActive })
    .from(users)
    .where(eq(users.email, normalizeEmail(identifier)))
  return user ?? null
}
