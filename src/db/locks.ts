import { sql } from 'drizzle-orm'
import type { DbOrTx } from './client.ts'

// Class rows follow the active term (students/classes.ts), and Aktifkan semester rewrites them for the term it activates.
// Everything that moves class rows holds this lock shared for its transaction, and Aktifkan holds it exclusive, so a
// status change or a kelas move never reads one active term while Aktifkan is switching to another. It is taken before
// any term row lock, in every path, so the two can't deadlock.
const CLASS_ROWS = 7_101_947

export const classRowsShared = (tx: DbOrTx) => tx.execute(sql`select pg_advisory_xact_lock_shared(${CLASS_ROWS})`)
export const classRowsExclusive = (tx: DbOrTx) => tx.execute(sql`select pg_advisory_xact_lock(${CLASS_ROWS})`)
