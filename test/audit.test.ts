import { expect, test } from 'vitest'
import { db } from '../src/db/client.ts'
import { auditLogs, users } from '../src/db/schema.ts'
import { recordAudit, recordAudits } from '../src/modules/audit/service.ts'
import { firstRow } from '../src/lib/rows.ts'

test('recordAudit stores every field', async () => {
  const u = firstRow(await db.insert(users).values({ name: 'A', email: 'a@spi.test', passwordHash: 'x' }).returning())
  await recordAudit({ actorId: u.id, action: 'user.roles_changed', entityType: 'user', entityId: u.id,
    before: { roles: [] }, after: { roles: ['dosen'] }, ip: '10.0.0.1' })
  const [row] = await db.select().from(auditLogs)
  expect(row).toMatchObject({ actorId: u.id, action: 'user.roles_changed', entityId: u.id,
    before: { roles: [] }, after: { roles: ['dosen'] }, ip: '10.0.0.1' })
})

test('an audit row written inside a rolled-back transaction disappears with it', async () => {
  await expect(db.transaction(async (tx) => {
    await recordAudit({ actorId: null, action: 'auth.login_failed', entityId: 'x' }, tx)
    throw new Error('rollback')
  })).rejects.toThrow('rollback')
  expect(await db.select().from(auditLogs)).toHaveLength(0)
})

test('the same email cannot be stored twice', async () => {
  await db.insert(users).values({ name: 'A', email: 'a@spi.test', passwordHash: 'x' })
  await expect(db.insert(users).values({ name: 'B', email: 'a@spi.test', passwordHash: 'x' })).rejects.toThrow()
})

test('recordAudits writes past one insert\'s parameter limit, in order', async () => {
  const entries = Array.from({ length: 12_000 }, (_, i) => ({ actorId: null, action: 'student.updated' as const, entityType: 'student', entityId: String(i), after: { i }, ip: null }))
  await recordAudits(entries)
  const rows = await db.select({ entityId: auditLogs.entityId }).from(auditLogs).orderBy(auditLogs.id)
  expect(rows.map((r) => r.entityId)).toEqual(entries.map((e) => e.entityId))
})
