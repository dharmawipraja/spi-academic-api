import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { db } from '../src/db/client.ts'
import { studentProfiles } from '../src/modules/students/schema.ts'
import { removeLatestPeriod } from '../src/modules/students/periods.ts'
import { makeStudent, setStatus } from './helpers.ts'

test('the database keeps a Status alumni for Lulus students only, and a workplace for Landbase and Onboard only', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const set = (v: Partial<typeof studentProfiles.$inferInsert>) => db.update(studentProfiles).set(v).where(eq(studentProfiles.id, s.profileId))
  const rejected = (v: Partial<typeof studentProfiles.$inferInsert>, constraint: string) => expect(set(v)).rejects.toMatchObject({ cause: { constraint_name: constraint } })
  await rejected({ alumniStatus: 'alumni' }, 'student_profiles_alumni_needs_lulus') // not Lulus
  await rejected({ workplace: 'Hotel A' }, 'student_profiles_workplace_fits') // no Status alumni
  await setStatus(s.profileId, 'lulus')
  await rejected({ alumniSince: '2027-01-05' }, 'student_profiles_alumni_since_fits') // a date with no status
  await rejected({ workplace: 'Hotel A' }, 'student_profiles_workplace_fits') // Lulus, but no Status alumni
  const since = { alumniSince: '2027-01-05' }
  await rejected({ alumniStatus: 'alumni', workplace: 'Hotel A', ...since }, 'student_profiles_workplace_fits')
  await rejected({ alumniStatus: 'landbase', workplace: '  ', ...since }, 'student_profiles_workplace_fits')
  await rejected({ alumniStatus: 'landbase', workplace: '', ...since }, 'student_profiles_workplace_fits')
  // A Status alumni needs its day, and Landbase and Onboard need to say where
  await rejected({ alumniStatus: 'alumni' }, 'student_profiles_alumni_since_needed')
  await rejected({ alumniStatus: 'landbase', ...since }, 'student_profiles_workplace_needed')
  await rejected({ alumniStatus: 'on_board', ...since }, 'student_profiles_workplace_needed')
  await set({ alumniStatus: 'landbase', workplace: 'The Mulia Resort', alumniSince: '2027-01-05' })
  // Leaving Lulus with a Status alumni
  await expect(db.transaction((tx) => removeLatestPeriod(tx, s.profileId))).rejects.toMatchObject({ cause: { constraint_name: 'student_profiles_alumni_needs_lulus' } })
})

test('Lulus is not a current status: a graduate can start another program', async () => {
  const a = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus' })
  await expect(makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd2', userId: a.userId })).resolves.toBeTruthy()
})
