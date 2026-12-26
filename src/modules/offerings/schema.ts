import { sql } from 'drizzle-orm'
import { boolean, check, date, index, integer, numeric, pgEnum, pgTable, primaryKey, text, time, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { users } from '../auth/schema.ts'
import { rooms } from '../rooms/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { studentProfiles } from '../students/schema.ts'
import { terms } from '../terms/schema.ts'

// Why a student is no longer in a class. The row stays, so a re-run or a rejoin can tell, and Phase 5 attendance survives:
// status = left In house mid-term (still listed, marked); moved = changed kelas or program; removed = taken out by hand;
// cancelled = the class was cancelled
export const enrollmentLeftEnum = pgEnum('enrollment_left', ['status', 'moved', 'removed', 'cancelled'])
// How the student came into the class: Buat kelas kuliah, their kelas (new, moved, back In house), or added by hand
export const enrollmentSourceEnum = pgEnum('enrollment_source', ['generated', 'kelas', 'manual'])

export const classOfferings = pgTable('class_offerings', {
  id: uuid().primaryKey().defaultRandom(),
  termId: uuid().notNull().references(() => terms.id, { onDelete: 'restrict' }),
  cohortId: uuid().notNull().references(() => cohorts.id, { onDelete: 'restrict' }),
  courseId: uuid().notNull().references(() => courses.id, { onDelete: 'restrict' }),
  semester: integer().notNull(),
  // The course's SKS when the class was made, so a later edit of the course doesn't rewrite past KRS and IPS. A trigger fills
  // it from the course when an insert leaves it out (the previous release does)
  sks: integer(),
  // The course's five weights when the class was made, frozen the same way; a trigger fills any left out (nilai-math.ts)
  weightKehadiran: integer(),
  weightTugas: integer(),
  weightSikap: integer(),
  weightPraktik: integer(),
  weightUjian: integer(),
  // A cancelled class stays, so Buat kelas kuliah doesn't make it again; it is gone from every list and KRS
  cancelledAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique('class_offerings_term_cohort_course_key').on(t.termId, t.cohortId, t.courseId),
  check('class_offerings_semester_min', sql`${t.semester} >= 1`),
  check('class_offerings_sks_range', sql`${t.sks} between 1 and 20`),
  check('class_offerings_weights_range', sql`${t.weightKehadiran} between 0 and 100 and ${t.weightTugas} between 0 and 100 and ${t.weightSikap} between 0 and 100 and ${t.weightPraktik} between 0 and 100 and ${t.weightUjian} between 0 and 100`),
  // One semester number per kelas per term: an exclusion constraint, written by hand in its migration (btree_gist)
])

export const offeringLecturers = pgTable('offering_lecturers', {
  offeringId: uuid().notNull().references(() => classOfferings.id, { onDelete: 'cascade' }),
  userId: uuid().notNull().references(() => users.id, { onDelete: 'restrict' }),
}, (t) => [
  primaryKey({ columns: [t.offeringId, t.userId] }),
  // A dosen's own classes (Kelas kuliah saya, and the checks before an account is switched off)
  index('offering_lecturers_user').on(t.userId),
])

export const offeringSlots = pgTable('offering_slots', {
  id: uuid().primaryKey().defaultRandom(),
  offeringId: uuid().notNull().references(() => classOfferings.id, { onDelete: 'cascade' }),
  day: integer().notNull(),
  startsAt: time().notNull(),
  endsAt: time().notNull(),
  // A copy of the room's name, kept in step by a rename (rooms/service.ts), so views read it without a join and the
  // previous release, which writes only this, still works
  room: text(),
  roomId: uuid().references(() => rooms.id, { onDelete: 'restrict' }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  // A class's jadwal, read with every meeting list
  index('offering_slots_offering').on(t.offeringId),
  check('offering_slots_day_range', sql`${t.day} between 1 and 7`),
  check('offering_slots_time_order', sql`${t.endsAt} > ${t.startsAt}`),
])

export const enrollments = pgTable('enrollments', {
  id: uuid().primaryKey().defaultRandom(),
  studentProfileId: uuid().notNull().references(() => studentProfiles.id, { onDelete: 'restrict' }),
  offeringId: uuid().notNull().references(() => classOfferings.id, { onDelete: 'cascade' }),
  // Copies of the class's term and course, filled by a trigger, so the database can hold one course per term per student
  termId: uuid().references(() => terms.id, { onDelete: 'restrict' }),
  courseId: uuid().references(() => courses.id, { onDelete: 'restrict' }),
  source: enrollmentSourceEnum().notNull().default('generated'),
  leftAt: timestamp({ withTimezone: true }),
  leftReason: enrollmentLeftEnum(),
  // Nilai per component, 0-100; null = not entered, 0 is a real score
  scoreKehadiran: numeric({ precision: 5, scale: 2 }),
  scoreTugas: numeric({ precision: 5, scale: 2 }),
  scoreSikap: numeric({ precision: 5, scale: 2 }),
  scorePraktik: numeric({ precision: 5, scale: 2 }),
  scoreUjian: numeric({ precision: 5, scale: 2 }),
  scoredById: uuid().references(() => users.id, { onDelete: 'restrict' }),
  scoredAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique('enrollments_student_offering_key').on(t.studentProfileId, t.offeringId),
  index('enrollments_offering_idx').on(t.offeringId),
  // Every class row of a term, for Mulai semester and the steps that catch a term up (students/classes.ts)
  index('enrollments_term').on(t.termId),
  check('enrollments_scores_range', sql`${t.scoreKehadiran} between 0 and 100 and ${t.scoreTugas} between 0 and 100 and ${t.scoreSikap} between 0 and 100 and ${t.scorePraktik} between 0 and 100 and ${t.scoreUjian} between 0 and 100`),
  check('enrollments_left_with_reason', sql`(${t.leftAt} is null) = (${t.leftReason} is null)`),
  // A student holds a course once per term: still in the class, or left In house mid-term and marked on its list
  uniqueIndex('enrollments_one_course_per_term').on(t.studentProfileId, t.termId, t.courseId).where(sql`${t.leftReason} is null or ${t.leftReason} = 'status'`),
])

// Pertemuan: one row per meeting, made from the weekly jadwal (offering_slots) by syncMeetings (meetings.ts). Absensi
// hangs off these rows, so a meeting is edited in place, never recreated, once it is edited or past.
export const classMeetings = pgTable('class_meetings', {
  id: uuid().primaryKey().defaultRandom(),
  offeringId: uuid().notNull().references(() => classOfferings.id, { onDelete: 'cascade' }),
  // Where the weekly jadwal put it (WITA day and time): the identity a rebuild matches on, never changed by an edit
  originalDate: date().notNull(),
  originalStartsAt: time().notNull(),
  date: date().notNull(),
  startsAt: time().notNull(),
  endsAt: time().notNull(),
  roomId: uuid().references(() => rooms.id, { onDelete: 'restrict' }),
  // Changed by Staf Akademik (or cancelled): a rebuild leaves it alone
  edited: boolean().notNull().default(false),
  // Set when the meeting is cancelled (Batalkan pertemuan)
  cancelledReason: text(),
  // Its weekday left the weekly jadwal, or its date the semester, after it was edited: Staf Akademik checks it
  needsCheck: boolean().notNull().default(false),
  // An extra meeting: added with Tambah pertemuan, or saved with Ubah after it was flagged. A rebuild doesn't flag it
  keptExtra: boolean().notNull().default(false),
  // A make-up (kuliah pengganti) of a date that was cancelled: why that date was cancelled, for "Pengganti dari ... (Nyepi)"
  makeUpReason: text(),
  // Berita acara: what was taught (Materi Pokok) and how (Metode Pembelajaran), written with the absensi. Required there
  // since 2026-12-26 (saveAttendance), so a meeting filled before that can have neither
  materi: text(),
  metode: text(),
  // Catatan, optional: the dosen's own remark, never shown to students
  catatan: text(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('class_meetings_time_order', sql`${t.endsAt} > ${t.startsAt}`),
  check('class_meetings_reason', sql`${t.cancelledReason} is null or btrim(${t.cancelledReason}) <> ''`),
  check('class_meetings_materi_length', sql`${t.materi} is null or char_length(${t.materi}) <= 1000`),
  check('class_meetings_metode_length', sql`${t.metode} is null or char_length(${t.metode}) <= 200`),
  check('class_meetings_catatan_length', sql`${t.catatan} is null or char_length(${t.catatan}) <= 1000`),
  index('class_meetings_offering_date').on(t.offeringId, t.date),
  index('class_meetings_date').on(t.date),
])

// Weeks of the weekly jadwal whose meeting Staf Akademik deleted (Hapus pertemuan), by the meeting's original date and time:
// a rebuild pairs each as if the meeting were still there, so it isn't made again
export const deletedMeetings = pgTable('deleted_meetings', {
  offeringId: uuid().notNull().references(() => classOfferings.id, { onDelete: 'cascade' }),
  originalDate: date().notNull(),
  originalStartsAt: time().notNull(),
}, (t) => [primaryKey({ columns: [t.offeringId, t.originalDate, t.originalStartsAt] })])

// Who teaches a meeting: the mata kuliah's dosen when made, or a dosen pengganti for that meeting only
export const meetingLecturers = pgTable('meeting_lecturers', {
  meetingId: uuid().notNull().references(() => classMeetings.id, { onDelete: 'cascade' }),
  userId: uuid().notNull().references(() => users.id, { onDelete: 'restrict' }),
}, (t) => [
  primaryKey({ columns: [t.meetingId, t.userId] }),
  // A dosen's own meetings (Beranda dosen)
  index('meeting_lecturers_user').on(t.userId),
])

// Absensi: one row per student a meeting's absensi was filled for; no row means not filled yet
export const attendanceStatusEnum = pgEnum('attendance_status', ['hadir', 'izin', 'sakit', 'alpa'])
export type AttendanceStatus = (typeof attendanceStatusEnum.enumValues)[number]

export const meetingAttendance = pgTable('meeting_attendance', {
  // restrict: a meeting (or a mata kuliah) with absensi can't be deleted, so a filled record never goes with it
  meetingId: uuid().notNull().references(() => classMeetings.id, { onDelete: 'restrict' }),
  studentProfileId: uuid().notNull().references(() => studentProfiles.id, { onDelete: 'restrict' }),
  status: attendanceStatusEnum().notNull(),
  updatedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.meetingId, t.studentProfileId] }),
  // One student's absensi over every class (Absensi saya), the largest table read by student
  index('meeting_attendance_student').on(t.studentProfileId),
])
