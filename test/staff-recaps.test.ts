import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { call, cookieFor, makeCohort, makeCourse, makeStudent, makeTerm, readXlsx } from './helpers.ts'

// Staff recaps: the Kelas kuliah list by nilai progress (SAK-14), and a kelas's absensi over its classes (SAK-13)

const app = createApp()
const ALL80 = { scoreKehadiran: '80', scoreTugas: '80', scoreSikap: '80', scorePraktik: '80', scoreUjian: '80' }

test('the Kelas kuliah list sorts by nilai progress and can hide classes whose nilai are complete (SAK-14)', async () => {
  const staf = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2026, label: 'A', code: 'FBS26A' })
  const offer = async (code: string, cancelled = false) => {
    const mk = await makeCourse(code, 2)
    const [o] = await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: mk.id, semester: 1, ...(cancelled ? { cancelledAt: new Date() } : {}) }).returning()
    return o
  }
  const a = await offer('MK101') // 2 of 2
  const b = await offer('MK102') // 1 of 2
  const c = await offer('MK103', true) // cancelled, 0 of 1
  await offer('MK104') // no rows: nothing missing
  const e = await offer('MK105') // 1 of 3, and a moved row that doesn't count
  let n = 0
  const row = async (o: typeof a, scored: boolean, leftReason?: 'moved') => {
    const s = await makeStudent({ cohortId: kelas.id, nim: `26FBS${1001 + n++}` })
    await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: o.id, termId: term.id, courseId: o.courseId, source: 'generated', ...(scored ? ALL80 : {}), ...(leftReason ? { leftReason, leftAt: new Date() } : {}) })
  }
  await row(a, true); await row(a, true)
  await row(b, true); await row(b, false)
  await row(c, false)
  await row(e, true); await row(e, false); await row(e, false); await row(e, false, 'moved')

  const codes = async (q: string) => (await (await call(app, 'GET', `/api/class-offerings?termId=${term.id}&${q}`, { cookie: staf })).json()).items.map((o: { course: { code: string } }) => o.course.code)
  // Least complete first (1/3, the cancelled 0/1 is 0 too), the complete ones (2/2, and 0/0) last
  expect(await codes('sort=nilai')).toEqual(['MK103', 'MK105', 'MK102', 'MK101', 'MK104'])
  expect((await codes('sort=nilai&dir=desc')).slice(0, 2).sort()).toEqual(['MK101', 'MK104'])
  // Only classes Tutup semester would warn about: not cancelled, a row still in the class without a final
  expect(await codes('incomplete=1&sort=nilai')).toEqual(['MK105', 'MK102'])
  const listed = (await (await call(app, 'GET', `/api/terms/${term.id}/close-preview`, { cookie: staf })).json()).incomplete.map((r: { offeringId: string }) => r.offeringId)
  expect(listed.sort()).toEqual([b.id, e.id].sort())
  // The download follows both
  const sheet = await readXlsx(await call(app, 'GET', `/api/class-offerings/export?termId=${term.id}&incomplete=1&sort=nilai`, { cookie: staf }))
  expect(sheet.slice(1).map((r) => [r[1], r[8]])).toEqual([['MK105', '1/3'], ['MK102', '1/2']])
})
