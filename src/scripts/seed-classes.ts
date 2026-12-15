import { and, asc, desc, eq, inArray, isNull, like, not, or } from 'drizzle-orm'
import { db } from '../db/client.ts'
import { newTemporaryPassword } from '../lib/passwords.ts'
import { witaDate } from '../lib/time.ts'
import { users } from '../modules/auth/schema.ts'
import { cohorts } from '../modules/cohorts/schema.ts'
import { courses } from '../modules/courses/schema.ts'
import { savePackage } from '../modules/curriculum/service.ts'
import { jurusan } from '../modules/jurusan/schema.ts'
import { classOfferings } from '../modules/offerings/schema.ts'
import { setLecturers, setSlots } from '../modules/offerings/service.ts'
import { generateClasses, planClasses } from '../modules/offerings/generation.ts'
import { students } from '../modules/students/schema.ts'
import { rooms } from '../modules/rooms/schema.ts'
import { terms } from '../modules/terms/schema.ts'
import type { TermKind } from '../modules/terms/schema.ts'
import { activateTerm, usualTermDates } from '../modules/terms/service.ts'
import { insertAccount } from '../modules/users/service.ts'
import { LEVEL_SEMESTERS, semesterKind } from '../types.ts'
import type { Level } from '../types.ts'
import { firstRow } from '../lib/rows.ts'
import { defined } from '../lib/test-support.ts'

// Made-up catalog in the shape of a hospitality and cruise-ship school: shared courses plus each jurusan's practice
// courses, semester by semester. D1 takes semesters 1-2, D2 1-4, D3 1-6, so a D2 or D3 reuses the D1 courses.
type Room = 'kitchen' | 'pastry' | 'restaurant' | 'bar' | 'room' | 'fo' | 'laundry' | 'computer' | 'theory'
type Field = 'kitchen' | 'pastry' | 'service' | 'bar' | 'hk' | 'fo' | 'english' | 'general'
type CourseDef = { code: string; name: string; sks: number; room: Room; field: Field }
const c = (code: string, name: string, sks: number, room: Room, field: Field): CourseDef => ({ code, name, sks, room, field })

const COMMON: CourseDef[][] = [
  [c('UMM101', 'English for Hospitality I', 2, 'theory', 'english'), c('UMM102', 'Hygiene, Sanitation & Food Safety', 2, 'theory', 'general'),
    c('UMM103', 'Grooming & Personality Development', 2, 'theory', 'general'), c('UMM104', 'Introduction to Hospitality & Cruise Industry', 2, 'theory', 'general')],
  [c('UMM201', 'English for Hospitality II', 2, 'theory', 'english'), c('UMM202', 'Basic Safety & First Aid', 2, 'theory', 'general')],
  [c('UMM301', 'English for Interview & Cruise Line', 2, 'theory', 'english'), c('UMM302', 'Computer Application (Opera PMS & Office)', 2, 'computer', 'general')],
  [c('UMM401', 'Customer Service Excellence', 2, 'theory', 'general')],
  [c('UMM501', 'Hospitality Supervision & Leadership', 2, 'theory', 'general'), c('UMM502', 'Hospitality Business & Entrepreneurship', 2, 'theory', 'general')],
  [c('UMM601', 'Human Resources in Hospitality', 2, 'theory', 'general')],
]
const MAJOR: Record<string, CourseDef[][]> = {
  FBP: [
    [c('FBP101', 'Basic Culinary & Kitchen Fundamentals', 4, 'kitchen', 'kitchen'), c('FBP102', 'Basic Pastry & Bakery', 3, 'pastry', 'pastry')],
    [c('FBP201', 'Western Cuisine', 4, 'kitchen', 'kitchen'), c('FBP202', 'Indonesian & Asian Cuisine', 3, 'kitchen', 'kitchen')],
    [c('FBP301', 'Advanced Pastry & Dessert', 4, 'pastry', 'pastry'), c('FBP302', 'Garde Manger & Buffet', 3, 'kitchen', 'kitchen')],
    [c('FBP401', 'Continental & Fusion Cuisine', 4, 'kitchen', 'kitchen'), c('FBP402', 'Menu Planning & Food Costing', 2, 'theory', 'kitchen')],
    [c('FBP501', 'Kitchen Management', 2, 'theory', 'kitchen'), c('FBP502', 'Chocolate & Sugar Art', 3, 'pastry', 'pastry')],
    [c('FBP601', 'Food Production for Cruise Galley', 4, 'kitchen', 'kitchen'), c('FBP602', 'Kitchen Purchasing & Store', 2, 'theory', 'kitchen')],
  ],
  FBS: [
    [c('FBS101', 'Basic F&B Service', 4, 'restaurant', 'service'), c('FBS102', 'Barista & Coffee Knowledge', 3, 'bar', 'bar')],
    [c('FBS201', 'Restaurant Service Techniques', 4, 'restaurant', 'service'), c('FBS202', 'Bar Operation & Mixology', 3, 'bar', 'bar')],
    [c('FBS301', 'Banquet & Room Service', 4, 'restaurant', 'service'), c('FBS302', 'Wine & Beverage Knowledge', 2, 'theory', 'bar')],
    [c('FBS401', 'Fine Dining Service', 4, 'restaurant', 'service'), c('FBS402', 'Advanced Mixology & Flair', 3, 'bar', 'bar')],
    [c('FBS501', 'F&B Service Management', 2, 'theory', 'service'), c('FBS502', 'Event & Catering Operation', 3, 'restaurant', 'service')],
    [c('FBS601', 'Cruise Ship Dining Operation', 4, 'restaurant', 'service'), c('FBS602', 'Beverage Cost Control', 2, 'theory', 'bar')],
  ],
  HK: [
    [c('HK101', 'Basic Housekeeping Operation', 4, 'room', 'hk'), c('HK102', 'Front Office Operation I', 3, 'fo', 'fo')],
    [c('HK201', 'Room Attendant Practice', 4, 'room', 'hk'), c('HK202', 'Laundry & Linen Operation', 3, 'laundry', 'hk')],
    [c('HK301', 'Public Area & Floor Care', 3, 'room', 'hk'), c('HK302', 'Front Office Operation II & Reservation', 3, 'fo', 'fo')],
    [c('HK401', 'Housekeeping Supervision', 2, 'theory', 'hk'), c('HK402', 'Guest Relation & Telephone Handling', 3, 'fo', 'fo')],
    [c('HK501', 'Rooms Division Management', 2, 'theory', 'hk'), c('HK502', 'Night Audit & Cashiering', 3, 'fo', 'fo')],
    [c('HK601', 'Cruise Ship Cabin Steward Practice', 4, 'room', 'hk'), c('HK602', 'Revenue Management Basics', 2, 'theory', 'fo')],
  ],
}
export const DEMO_COURSES: CourseDef[] = [...COMMON.flat(), ...Object.values(MAJOR).flat(2)]

const isPractice = (d: CourseDef) => d.room !== 'theory' && d.room !== 'computer'
const weightsOf = (d: CourseDef) => isPractice(d) ? { kehadiran: 10, tugas: 10, praktik: 50, ujian: 30 }
  : d.field === 'english' ? { kehadiran: 10, tugas: 30, praktik: 20, ujian: 40 }
  : d.room === 'computer' ? { kehadiran: 10, tugas: 20, praktik: 40, ujian: 30 }
  : { kehadiran: 10, tugas: 30, praktik: 0, ujian: 60 }

export const DEMO_ROOMS: Record<Room, string[]> = {
  kitchen: ['Main Kitchen', 'Training Kitchen'], pastry: ['Pastry & Bakery Lab'], restaurant: ['Mock-up Restaurant', 'Fine Dining Lab'],
  bar: ['Bar & Barista Lab'], room: ['Mock-up Room 1', 'Mock-up Room 2'], fo: ['Front Office Lab'], laundry: ['Laundry Lab'],
  computer: ['Lab Komputer'], theory: ['Ruang 101', 'Ruang 102', 'Ruang 103', 'Ruang 201', 'Ruang 202', 'Ruang 203'],
}

// dosen01-05 come from seed:demo (the magang pembimbing); the rest are made here on the same @demo.local emails, so
// seed:demo --reset removes them too
const LECTURER_FIELDS: { name?: string; fields: Field[] }[] = [
  { fields: ['kitchen'] }, { fields: ['hk'] }, { fields: ['service'] }, { fields: ['fo', 'hk'] }, { fields: ['bar'] },
  { name: 'I Ketut Wirata', fields: ['kitchen'] }, { name: 'Ni Made Suastini', fields: ['pastry'] },
  { name: 'I Putu Eka Mahardika', fields: ['kitchen', 'pastry'] }, { name: 'Kadek Dwi Antara', fields: ['service', 'bar'] },
  { name: 'Ni Komang Sri Widari', fields: ['hk'] }, { name: 'I Gusti Ngurah Bagus', fields: ['fo'] },
  { name: 'Desak Putu Rahayu', fields: ['english'] }, { name: 'Ni Wayan Yuliani', fields: ['english'] },
  { name: 'Anak Agung Gede Oka', fields: ['general'] }, { name: 'Ni Kadek Ayu Lestari', fields: ['general', 'english'] },
  { name: 'I Nyoman Suarjana', fields: ['service'] }, { name: 'Made Dian Pertiwi', fields: ['fo', 'hk'] },
  { name: 'I Made Arsana', fields: ['general'] }, { name: 'Ni Putu Ratna Dewi', fields: ['general'] },
  { name: 'Komang Adi Wiguna', fields: ['general', 'english'] }, { name: 'Luh Gede Sukmawati', fields: ['english'] },
]

// Monday to Saturday, four two-hour periods with lunch at 12:00. A practice course of 3+ SKS takes a half day.
const DAYS = [1, 2, 3, 4, 5, 6]
const PERIODS: [string, string][] = [['08:00', '10:00'], ['10:00', '12:00'], ['13:00', '15:00'], ['15:00', '17:00']]

// The term the date falls in: Ganjil from August to January, Genap from February to July
export function termOn(now: Date): { academicYear: number; kind: TermKind } {
  const day = witaDate(now)
  const year = Number(day.slice(0, 4)), month = Number(day.slice(5, 7))
  return month >= 8 ? { academicYear: year, kind: 'ganjil' } : month === 1 ? { academicYear: year - 1, kind: 'ganjil' } : { academicYear: year - 1, kind: 'genap' }
}

type Offering = { id: string; cohortId: string; code: string }
type Plan = { offeringId: string; lecturerIds: string[]; slots: { day: number; startsAt: string; endsAt: string; room: string }[] }

// Greedy timetable with no kelas, room or dosen in two places at once. Deterministic: same input, same timetable.
export function buildTimetable(offerings: Offering[], lecturers: { id: string; fields: Field[] }[]): Plan[] {
  const byCode = new Map(DEMO_COURSES.map((d) => [d.code, d]))
  const busy = new Map<string, Set<string>>()
  const free = (key: string, cells: string[]) => !cells.some((x) => busy.get(key)?.has(x))
  const take = (key: string, cells: string[]) => { const s = busy.get(key) ?? new Set(); cells.forEach((x) => s.add(x)); busy.set(key, s) }
  const load = (id: string) => busy.get(`dosen ${id}`)?.size ?? 0
  const plans: Plan[] = []
  const kelasOrder = [...new Set(offerings.map((o) => o.cohortId))]
  for (const [k, cohortId] of kelasOrder.entries()) {
    // The half-day practice courses first, while the week is still open
    const mine = offerings.filter((o) => o.cohortId === cohortId && byCode.has(o.code))
      .map((o) => ({ o, d: byCode.get(o.code)! }))
      .sort((a, b) => Number(isPractice(b.d) && b.d.sks >= 3) - Number(isPractice(a.d) && a.d.sks >= 3) || a.d.code.localeCompare(b.d.code))
    for (const [i, { o, d }] of mine.entries()) {
      const span = isPractice(d) && d.sks >= 3 ? 2 : 1
      const starts = span === 2 ? [0, 2] : [0, 1, 2, 3]
      const qualified = lecturers.filter((l) => l.fields.includes(d.field))
      let placed: Plan | undefined
      // Start on a different day per kelas and course, so a kelas's week is spread out
      for (let n = 0; n < DAYS.length && !placed; n++) {
        const day = defined(DAYS[(k + i * 2 + n) % DAYS.length], 'day')
        for (const p of starts) {
          const cells = Array.from({ length: span }, (_, j) => `${day}.${p + j}`)
          if (!free(`kelas ${cohortId}`, cells)) continue
          const room = DEMO_ROOMS[d.room].find((r) => free(`room ${r}`, cells))
          const team = qualified.filter((l) => free(`dosen ${l.id}`, cells)).sort((a, b) => load(a.id) - load(b.id))
          if (!room || !team.length) continue
          // Two dosen on a practice class when a second one is free, as kitchens and labs are usually run
          const chosen = team.slice(0, isPractice(d) && team.length > 1 ? 2 : 1)
          take(`kelas ${cohortId}`, cells)
          take(`room ${room}`, cells)
          chosen.forEach((l) => take(`dosen ${l.id}`, cells))
          placed = { offeringId: o.id, lecturerIds: chosen.map((l) => l.id), slots: [{ day, startsAt: defined(PERIODS[p], 'period')[0], endsAt: defined(PERIODS[p + span - 1], 'period')[1], room }] }
          break
        }
      }
      if (!placed) throw new Error(`Tidak ada jadwal kosong untuk ${d.code} (kelas ${cohortId}); tambah ruang atau dosen contoh`)
      plans.push(placed)
    }
  }
  return plans
}

export async function seedClasses(opts: { nodeEnv?: string; now?: Date } = {}) {
  if (opts.nodeEnv === 'production') throw new Error('seed:kelas tidak boleh dijalankan di production')
  const [real] = await db.select({ id: students.id }).from(students).innerJoin(users, eq(users.id, students.userId))
    .where(or(isNull(users.email), not(like(users.email, '%@demo.local')))).limit(1)
  if (real) throw new Error('Database sudah berisi mahasiswa asli; seed:kelas dibatalkan')
  const actor = { id: null, ip: null }

  // Lecturers: the five from seed:demo, plus the rest
  const lecturers: { id: string; fields: Field[] }[] = []
  const { passwordHash } = await newTemporaryPassword()
  for (const [i, l] of LECTURER_FIELDS.entries()) {
    const email = `dosen${String(i + 1).padStart(2, '0')}@demo.local`
    const [found] = await db.select({ id: users.id }).from(users).where(eq(users.email, email))
    if (!found && !l.name) throw new Error('Dosen contoh belum ada; jalankan pnpm seed:demo dulu')
    const id = found?.id ?? await db.transaction((tx) => insertAccount(tx, { name: l.name!, email, roles: ['dosen'], passwordHash }, actor))
    lecturers.push({ id, fields: l.fields })
  }

  // Courses only when missing, like the kelas in seed:demo: a re-seed keeps what staff changed
  await db.insert(courses).values(DEMO_COURSES.map((d) => {
    const w = weightsOf(d)
    return { code: d.code, name: d.name, sks: d.sks, weightKehadiran: w.kehadiran, weightTugas: w.tugas, weightPraktik: w.praktik, weightUjian: w.ujian }
  })).onConflictDoNothing()
  const courseIds = new Map((await db.select({ id: courses.id, code: courses.code }).from(courses).where(inArray(courses.code, DEMO_COURSES.map((d) => d.code)))).map((r) => [r.code, r.id]))

  const jurusanRows = await db.select({ id: jurusan.id, code: jurusan.code }).from(jurusan).where(inArray(jurusan.code, Object.keys(MAJOR)))
  if (jurusanRows.length !== 3) throw new Error('Jurusan FBP, FBS dan HK belum ada; jalankan seed data acuan dulu')
  let packages = 0
  for (const j of jurusanRows) for (const level of ['d1', 'd2', 'd3'] as Level[]) for (let s = 1; s <= LEVEL_SEMESTERS[level]; s++) {
    if (semesterKind(level, s) !== 'kuliah') continue
    const list = [...defined(COMMON[s - 1], `semester ${s}`), ...defined(MAJOR[j.code]?.[s - 1], `${j.code} semester ${s}`)]
    await savePackage({ jurusanId: j.id, level, semester: s, courseIds: list.map((d) => courseIds.get(d.code)!) }, actor)
    packages++
  }

  // This term, made active unless staff already chose one
  const wanted = termOn(opts.now ?? new Date())
  await db.insert(terms).values({ ...wanted, ...usualTermDates(wanted.academicYear, wanted.kind) }).onConflictDoNothing()
  let [term] = await db.select().from(terms).where(eq(terms.isActive, true))
  if (!term) {
    const made = firstRow(await db.select().from(terms).where(and(eq(terms.academicYear, wanted.academicYear), eq(terms.kind, wanted.kind))))
    await activateTerm(made.id, actor)
    term = { ...made, isActive: true }
  }

  // Buat kelas kuliah, as staff would: every kelas with In house students, at the semester the dialog proposes
  const plan = await planClasses(term.id)
  const picked = plan.items.filter((i) => i.activeStudents > 0 && i.packageCourses > 0 && i.proposedSemester <= i.maxSemester)
  if (picked.length) await generateClasses({ termId: term.id, cohorts: picked.map((i) => ({ cohortId: i.cohort.id, semester: i.proposedSemester })) }, actor)

  const offerings = await db.select({ id: classOfferings.id, cohortId: classOfferings.cohortId, code: courses.code }).from(classOfferings)
    .innerJoin(courses, eq(courses.id, classOfferings.courseId)).innerJoin(cohorts, eq(cohorts.id, classOfferings.cohortId)).innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId))
    .where(eq(classOfferings.termId, term.id))
    .orderBy(asc(jurusan.code), desc(cohorts.intakeYear), asc(cohorts.label), asc(courses.code))
  const timetable = buildTimetable(offerings, lecturers)
  // The room list, made when missing like the courses; a jadwal picks from it
  const roomNames = Object.values(DEMO_ROOMS).flat()
  await db.insert(rooms).values(roomNames.map((name) => ({ name }))).onConflictDoNothing()
  const roomId = new Map((await db.select({ id: rooms.id, name: rooms.name }).from(rooms).where(inArray(rooms.name, roomNames))).map((r) => [r.name, r.id]))
  for (const p of timetable) {
    await setLecturers(p.offeringId, p.lecturerIds, actor)
    await setSlots(p.offeringId, p.slots.map(({ room, ...s }) => ({ ...s, roomId: roomId.get(room)! })), actor)
  }
  const name = `${term.kind === 'ganjil' ? 'Ganjil' : 'Genap'} ${term.academicYear}/${term.academicYear + 1}`
  return { term: name, courses: courseIds.size, packages, classes: timetable.length, lecturers: lecturers.length }
}

if (import.meta.main) {
  try {
    const r = await seedClasses({ nodeEnv: process.env.NODE_ENV })
    console.log(`Semester ${r.term}: ${r.courses} mata kuliah, ${r.packages} paket kurikulum, ${r.classes} kelas kuliah berjadwal, ${r.lecturers} dosen contoh`)
  } catch (err) {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  } finally {
    await db.$client.end()
  }
}
