import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { db } from '../src/db/client.ts'
import { studentProfiles } from '../src/modules/students/schema.ts'
import { makeStudent } from './helpers.ts'

test('the database keeps a Status alumni for Lulus students only, and a workplace for Landbase and Onboard only', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const set = (v: Partial<typeof studentProfiles.$inferInsert>) => db.update(studentProfiles).set(v).where(eq(studentProfiles.id, s.profileId))
  const rejected = (v: Partial<typeof studentProfiles.$inferInsert>, constraint: string) => expect(set(v)).rejects.toMatchObject({ cause: { constraint_name: constraint } })
  await rejected({ alumniStatus: 'alumni' }, 'student_profiles_alumni_needs_lulus') // not Lulus
  await rejected({ workplace: 'Hotel A' }, 'student_profiles_workplace_fits') // no Status alumni
  await set({ status: 'lulus' })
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
  await rejected({ status: 'training' }, 'student_profiles_alumni_needs_lulus') // leaving Lulus with a Status alumni
})

test('the old status column follows the new ones until it is dropped', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'training' })
  const legacy = async () => (await db.select({ v: studentProfiles.legacyStatus }).from(studentProfiles).where(eq(studentProfiles.id, s.profileId)))[0].v
  const set = (v: Partial<typeof studentProfiles.$inferInsert>) => db.update(studentProfiles).set(v).where(eq(studentProfiles.id, s.profileId))
  expect(await legacy()).toBe('training')
  await set({ status: 'lulus' })
  expect(await legacy()).toBe('alumni')
  await set({ alumniStatus: 'on_board', workplace: 'Kapal Ocean Pearl', alumniSince: '2027-01-05' })
  expect(await legacy()).toBe('on_board')
  await set({ legacyStatus: 'cuti' }) // a write that touches neither new column is left as written
  expect(await legacy()).toBe('cuti')
})

test('Lulus is not a current status: a graduate can start another program under a new NIM', async () => {
  const a = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus' })
  await expect(makeStudent({ nim: '26FBS2001', jurusan: 'FBS', level: 'd2', userId: a.userId })).resolves.toBeTruthy()
})
