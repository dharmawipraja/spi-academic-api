import { eq, sql } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { studentProfiles } from '../students/schema.ts'
import { users } from './schema.ts'

export const normalizeEmail = (email: string): string => email.trim().toLowerCase()

// An identifier with '@' is an email; anything else is a NIM, matched on profiles of any status
export async function findUserForLogin(identifier: string) {
  // A student whose every profile is Keluar can't sign in, the same as a deactivated account
  const left = sql`coalesce((select bool_and(${studentProfiles.status} = 'keluar') from ${studentProfiles} where ${studentProfiles.userId} = ${users.id}), false)`
  const cols = { id: users.id, passwordHash: users.passwordHash, isActive: sql<boolean>`${users.isActive} and not ${left}` }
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
