import { asc, eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { db } from '../src/db/client.ts'
import { checkData } from '../src/db/invariants.ts'
import { userRoles } from '../src/modules/auth/schema.ts'
import { classOfferings, enrollments, offeringLecturers, offeringSlots } from '../src/modules/offerings/schema.ts'
import { terms } from '../src/modules/terms/schema.ts'
import { DEMO_COURSES, seedClasses, termOn } from '../src/scripts/seed-classes.ts'
import { resetDemo, seedDemo } from '../src/scripts/seed-demo.ts'
import { makeStudent, ownerDb } from './helpers.ts'

const NOW = new Date('2026-11-05T00:00:00Z')

test('termOn: Ganjil from August to January, Genap from February to July', () => {
  expect(termOn(new Date('2026-11-05T00:00:00Z'))).toEqual({ academicYear: 2026, kind: 'ganjil' })
  expect(termOn(new Date('2027-01-20T00:00:00Z'))).toEqual({ academicYear: 2026, kind: 'ganjil' })
  expect(termOn(new Date('2027-03-01T00:00:00Z'))).toEqual({ academicYear: 2026, kind: 'genap' })
})

test('seed:kelas gives every class dosen and a schedule with no kelas, room or dosen in two places, and a re-run changes nothing', { timeout: 120_000 }, async () => {
  await seedDemo(ownerDb, { now: NOW })
  const r = await seedClasses({ now: NOW })
  expect(r).toMatchObject({ term: 'Ganjil 2026/2027', courses: DEMO_COURSES.length, packages: 3 * (2 + 4 + 6) })
  expect(r.classes).toBeGreaterThan(20)
  expect((await db.select().from(terms).where(eq(terms.isActive, true))).map((t) => t.academicYear)).toEqual([2026])

  const offerings = await db.select().from(classOfferings)
  const slots = await db.select().from(offeringSlots).orderBy(asc(offeringSlots.offeringId))
  const teachers = await db.select().from(offeringLecturers)
  expect(offerings).toHaveLength(r.classes)
  expect(offerings.every((o) => slots.some((s) => s.offeringId === o.id) && teachers.some((t) => t.offeringId === o.id))).toBe(true)
  const dosen = new Set((await db.select().from(userRoles).where(eq(userRoles.role, 'dosen'))).map((u) => u.userId))
  expect(teachers.every((t) => dosen.has(t.userId))).toBe(true)
  expect((await db.select().from(enrollments)).length).toBeGreaterThan(0)

  // Same day and overlapping hours: never the same kelas, room or dosen
  const kelasOf = new Map(offerings.map((o) => [o.id, o.cohortId]))
  const dosenOf = (id: string) => teachers.filter((t) => t.offeringId === id).map((t) => t.userId)
  for (const a of slots) for (const b of slots) {
    if (a.id >= b.id || a.day !== b.day || a.startsAt >= b.endsAt || b.startsAt >= a.endsAt) continue
    expect(kelasOf.get(a.offeringId)).not.toBe(kelasOf.get(b.offeringId))
    expect(a.room).not.toBe(b.room)
    expect(dosenOf(a.offeringId).filter((d) => dosenOf(b.offeringId).includes(d))).toEqual([])
  }

  expect(await seedClasses({ now: NOW })).toEqual(r)
  expect(await db.select().from(classOfferings)).toHaveLength(r.classes)
  expect((await db.select().from(offeringSlots).orderBy(asc(offeringSlots.offeringId))).map(({ id: _, createdAt: __, ...s }) => s))
    .toEqual(slots.map(({ id: _, createdAt: __, ...s }) => s))
  // Every data rule passes, the one that needs an active semester included
  expect((await checkData(ownerDb)).filter((x) => x.status !== 'pass')).toEqual([])
  // The reset still works with the extra dosen on classes
  await resetDemo(ownerDb)
  expect(await db.select().from(offeringLecturers)).toEqual([])
})

test('seed:kelas refuses in production and next to real students', async () => {
  await expect(seedClasses({ nodeEnv: 'production' })).rejects.toThrow('tidak boleh dijalankan di production')
  await makeStudent({ jurusan: 'FBS', level: 'd1', nim: '26FBS9001' })
  await expect(seedClasses({ now: NOW })).rejects.toThrow('mahasiswa asli')
})
