import { eq, sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { db } from '../src/db/client.ts'
import { setupAppRole } from '../src/db/roles.ts'
import { env } from '../src/env.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { recordAudit } from '../src/modules/audit/service.ts'
import { users } from '../src/modules/auth/schema.ts'
import { appSettings } from '../src/modules/settings/schema.ts'
import { createUser, ownerDb } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'

// The API logs in as its own role (DATABASE_URL): rows only, and the audit log is add-only
const denied = { cause: { code: '42501' } } // insufficient_privilege

test('the app role can add audit rows but not change or delete them', async () => {
  await recordAudit({ actorId: null, action: 'auth.login_failed', entityType: 'login', entityId: 'x', ip: null })
  await expect(db.update(auditLogs).set({ action: 'auth.login' })).rejects.toMatchObject(denied)
  await expect(db.delete(auditLogs)).rejects.toMatchObject(denied)
  expect(await db.$count(auditLogs)).toBe(1)
})

test('the app role cannot delete users, which would blank the actor on their audit rows', async () => {
  const { id } = await createUser()
  await recordAudit({ actorId: id, action: 'auth.login', entityType: 'user', entityId: id, ip: null })
  await expect(db.delete(users).where(eq(users.id, id))).rejects.toMatchObject(denied)
  const row = firstRow(await db.select({ actorId: auditLogs.actorId }).from(auditLogs))
  expect(row.actorId).toBe(id)
})

test('the app role cannot delete the settings row, which holds the running certificate count', async () => {
  await expect(db.delete(appSettings)).rejects.toMatchObject(denied)
  expect(await db.$count(appSettings)).toBe(1)
})

test('the app role cannot change the schema', async () => {
  await expect(db.execute(sql`create table app_role_probe (id int)`)).rejects.toMatchObject(denied)
})

test('the app role gives up on a stuck query or an abandoned transaction', async () => {
  const [row] = await db.execute<{ statement: string; idle: string }>(
    sql`select current_setting('statement_timeout') as statement, current_setting('idle_in_transaction_session_timeout') as idle`,
  )
  expect(row).toEqual({ statement: '30s', idle: '1min' })
})

test('the app compiles no query plans (JIT), which took 1.5 s of the Nilai filter count', async () => {
  const [row] = await db.execute<{ jit: string }>(sql`select current_setting('jit') as jit`)
  expect(row).toEqual({ jit: 'off' })
})

test('setting up the app role refuses the owner, which would leave the API with full rights', async () => {
  await expect(setupAppRole(ownerDb, env.DATABASE_OWNER_URL!)).rejects.toThrow(/its own role/)
})
