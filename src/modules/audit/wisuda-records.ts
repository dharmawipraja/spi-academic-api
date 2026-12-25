import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { wisudaRecords } from '../graduation/schema.ts'
import { auditLogs } from './schema.ts'

const removedId = sql<string>`${auditLogs.before}->>'wisudaRecordId'`

/**
 * The program entry behind each wisuda record, asked by entry or by record. The audit rows of the wisuda steps are about the
 * record, which Urungkan lulus deletes: a deleted one is found by the undo's own audit row, which names it (removeLulus). A
 * Lulus the upload made, before 2026-11-28, was taken back by Urungkan unggah laporan, so an old row of that can name one.
 */
export async function wisudaRecordEntries(by: { profileIds: string[] } | { recordIds: string[] }): Promise<{ id: string; profileId: string }[]> {
  if (!('profileIds' in by ? by.profileIds : by.recordIds).length) return []
  const [kept, removed] = await Promise.all([
    db.select({ id: wisudaRecords.id, profileId: wisudaRecords.studentProfileId }).from(wisudaRecords)
      .where('profileIds' in by ? inArray(wisudaRecords.studentProfileId, by.profileIds) : inArray(wisudaRecords.id, by.recordIds)),
    db.selectDistinct({ id: removedId, profileId: sql<string>`${auditLogs.entityId}` }).from(auditLogs)
      .where(and(eq(auditLogs.entityType, 'student'), inArray(auditLogs.action, ['student.lulus_undone', 'magang.laporan_undone']), sql`${removedId} is not null`,
        'profileIds' in by ? inArray(auditLogs.entityId, by.profileIds) : inArray(removedId, by.recordIds))),
  ])
  return [...kept, ...removed]
}
