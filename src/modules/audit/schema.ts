import { bigint, index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { users } from '../auth/schema.ts'

export const auditLogs = pgTable('audit_logs', {
  id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  actorId: uuid().references(() => users.id, { onDelete: 'set null' }),
  action: text().notNull(),
  entityType: text(),
  entityId: text(),
  before: jsonb(),
  after: jsonb(),
  ip: text(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index().on(t.createdAt),
  index().on(t.action, t.entityId, t.createdAt),
  index().on(t.entityType, t.entityId),
  // The audit log filtered by who did it, newest first
  index().on(t.actorId, t.createdAt),
])
