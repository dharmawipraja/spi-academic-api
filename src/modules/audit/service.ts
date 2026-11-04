import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { auditLogs } from './schema.ts'

// Later phases add to this union
export type AuditAction =
  | 'auth.login'
  | 'auth.login_failed'
  | 'auth.password_changed'
  | 'auth.password_change_failed'
  | 'user.created'
  | 'user.updated'
  | 'user.roles_changed'
  | 'user.password_reset'

export type AuditEntry = {
  actorId: string | null
  action: AuditAction
  entityType?: string
  entityId?: string
  before?: unknown
  after?: unknown
  ip?: string | null
}

// Pass the caller's transaction so the audit row commits or rolls back with the change
export async function recordAudit(entry: AuditEntry, tx: DbOrTx = db): Promise<void> {
  await tx.insert(auditLogs).values(entry)
}
