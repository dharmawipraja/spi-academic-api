import { eq, sql } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { studentProfiles } from '../students/schema.ts'
import { users } from './schema.ts'

export const normalizeEmail = (email: string): string => email.trim().toLowerCase()

// An identifier with '@' is an email; anything else is a NIM, matched on profiles of any status
export async function findUserForLogin(identifier: string) {
  const cols = { id: users.id, passwordHash: users.passwordHash, isActive: users.isActive }
  if (identifier.includes('@')) {
    const [user] = await db.select(cols).from(users).where(eq(users.email, normalizeEmail(identifier)))
    return user ?? null
  }
  const [user] = await db
    .select(cols)
    .from(studentProfiles)
    .innerJoin(users, eq(users.id, studentProfiles.userId))
    .where(eq(studentProfiles.nim, sql`upper(btrim(${identifier}))`))
  return user ?? null
}
