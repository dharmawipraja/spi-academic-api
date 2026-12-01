import { eq, inArray, sql } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { EMPLOYEE_ROLES } from '../../types.ts'
import { statusPeriods, students } from '../students/schema.ts'
import { userRoles, users } from './schema.ts'

export const normalizeEmail = (email: string): string => email.trim().toLowerCase()

// A student whose every program entry is Keluar or Naik program left SPI without graduating, and can't use the system, the
// same as a deactivated account: no login, and no request on a session they still hold. An account that also holds an
// employee role is someone who works here now, and stays in.
export const leftSpi = sql<boolean>`(coalesce((select bool_and(${statusPeriods.status} in ('keluar', 'naik_program')) from ${statusPeriods} join ${students} on ${students.id} = ${statusPeriods.studentId} where ${students.userId} = ${users.id} and ${statusPeriods.current}), false)
  and not exists (select 1 from ${userRoles} where ${userRoles.userId} = ${users.id} and ${inArray(userRoles.role, [...EMPLOYEE_ROLES])}))`

// An identifier with '@' is an email; anything else is a NIM, whatever the status of the student's programs
export async function findUserForLogin(identifier: string) {
  const cols = { id: users.id, passwordHash: users.passwordHash, mustChangePassword: users.mustChangePassword, passwordSetAt: users.passwordSetAt, isActive: sql<boolean>`${users.isActive} and not ${leftSpi}` }
  if (identifier.includes('@')) {
    const [user] = await db.select(cols).from(users).where(eq(users.email, normalizeEmail(identifier)))
    return user ?? null
  }
  const [user] = await db
    .select(cols)
    .from(students)
    .innerJoin(users, eq(users.id, students.userId))
    .where(eq(students.nim, sql`upper(btrim(${identifier}))`))
  return user ?? null
}
