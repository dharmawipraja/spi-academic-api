import { sql } from 'drizzle-orm'
import { boolean, check, date, foreignKey, index, pgEnum, pgTable, pgView, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { studentProfiles } from '../students/schema.ts'
import type { WaitingBecause, WisudaWord } from './words.ts'

// The step that made the entry Lulus (ruling R15): the laporan upload, when biaya kuliah was already lunas, or a later
// Luluskan. Each Urungkan undoes only its own step.
export const lulusViaEnum = pgEnum('lulus_via', ['unggah', 'luluskan'])
export type LulusVia = (typeof lulusViaEnum.enumValues)[number]

// A wisuda round (gelombang). One is open at a time; the date and location stay empty (TBA) until staff know them.
export const graduationRounds = pgTable('graduation_rounds', {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull().unique(),
  // Pendaftaran tutup, a WITA day: a laporan received on or before it joins this gelombang; students see it as the pay-by date
  registrationClosesOn: date({ mode: 'string' }).notNull(),
  // Shown to students under "Bayar biaya wisuda": amount, bank account
  paymentInstructions: text().notNull(),
  ceremonyAt: timestamp({ withTimezone: true }),
  location: text(),
  closedAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('graduation_rounds_one_open').on(sql`(true)`).where(sql`${t.closedAt} is null`),
])

// What a student's entry in a closed gelombang ended as (spec 2026-11-18 §6.4)
export const wisudaOutcomeEnum = pgEnum('wisuda_outcome', ['hadir', 'tidak_hadir', 'tidak_ikut'])

// One per Lulus program entry (spec 2026-11-18 §6.1): the facts that carry over from one gelombang to the next. The fee
// tick keeps its moment; who ticked it is in the audit log. Batal wisuda keeps its reason and moment.
export const wisudaRecords = pgTable('wisuda_records', {
  id: uuid().primaryKey().defaultRandom(),
  studentProfileId: uuid().notNull().unique().references(() => studentProfiles.id, { onDelete: 'restrict' }),
  lulusVia: lulusViaEnum().notNull(),
  feePaidAt: timestamp({ withTimezone: true }),
  batalReason: text(),
  batalAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [check('wisuda_records_batal_whole', sql`(${t.batalReason} is null) = (${t.batalAt} is null)`)])

// One per gelombang a student joined: when, a Tidak ikut reason, and at closing what it ended as. Only a student with a
// wisuda record has one.
export const wisudaEntries = pgTable('wisuda_entries', {
  roundId: uuid().notNull().references(() => graduationRounds.id, { onDelete: 'restrict' }),
  studentProfileId: uuid().notNull(),
  joinedAt: timestamp({ withTimezone: true }).notNull(),
  tidakIkutReason: text(),
  // The reason is the one closing wrote itself ("belum bayar biaya wisuda", "biaya kuliah belum lunas"), not one staff typed:
  // only an automatic "biaya kuliah belum lunas" can be corrected to Hadir (Koreksi kehadiran)
  tidakIkutAuto: boolean().notNull().default(false),
  outcome: wisudaOutcomeEnum(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.roundId, t.studentProfileId] }),
  // Named: the generated name passes Postgres's 63-character limit
  foreignKey({ name: 'wisuda_entries_record_fk', columns: [t.studentProfileId], foreignColumns: [wisudaRecords.studentProfileId] }).onDelete('restrict'),
  index('wisuda_entries_student').on(t.studentProfileId),
  // A Tidak ikut outcome keeps the reason it was recorded with
  check('wisuda_entries_tidak_ikut_reason', sql`${t.outcome} is distinct from 'tidak_ikut' or ${t.tidakIkutReason} is not null`),
  // ...and Hadir or Tidak hadir carries none: an entry's reason is only ever a Tidak ikut one
  check('wisuda_entries_reason_only_tidak_ikut', sql`${t.outcome} is null or ${t.outcome} = 'tidak_ikut' or ${t.tidakIkutReason} is null`),
  check('wisuda_entries_auto_is_tidak_ikut', sql`not ${t.tidakIkutAuto} or (${t.outcome} is not distinct from 'tidak_ikut' and ${t.tidakIkutReason} is not null)`),
])

/**
 * Each wisuda record's word (spec 2026-11-18 §6.2), worked out from the facts above and kasir's copy of the payment
 * account: the only place it is decided, and every list, filter, export and the portal read it here. The checks, in order:
 * Hadir at a closed gelombang, Batal, not in the open gelombang (Menunggu), a Tidak ikut reason, no fee tick, not lunas,
 * Terdaftar. lunas is tuitionLunas (words.ts) in SQL: kasir's Total bayar is known and nothing is left, or kasir has no
 * Total bayar and the entry is ticked Lunas, dikonfirmasi keuangan (SAK-111), or the student went on to a later program
 * from this entry. roundId is the open gelombang's entry; lastRound* is the latest closed gelombang
 * the student was in; waitingBecause says why a Menunggu student waits; tidakIkutReason is the reason the Tidak ikut word,
 * or the wait, is about. Columns are typed by hand, as latest_magang's.
 */
export const wisudaStatus = pgView('wisuda_status', {
  studentProfileId: uuid().notNull(),
  recordId: uuid().notNull(),
  word: text().notNull().$type<WisudaWord>(),
  roundId: uuid(),
  feePaidAt: timestamp({ withTimezone: true }),
  lunas: boolean().notNull(),
  waitingBecause: text().$type<WaitingBecause>(),
  lastRoundId: uuid(),
  lastRoundName: text(),
  tidakIkutReason: text(),
}).as(sql`select w.student_profile_id, w.record_id, w.word, w.round_id, w.fee_paid_at, w.lunas,
  case when w.word = 'menunggu' then case
    when w.last_outcome in ('tidak_ikut', 'tidak_hadir') then w.last_outcome::text
    when w.open_round_id is not null then 'lulus_setelah_tutup'
    else 'belum_ada_gelombang' end end as waiting_because,
  w.last_round_id, w.last_round_name,
  case when w.word = 'tidak_ikut' then w.open_reason when w.word = 'menunggu' and w.last_outcome = 'tidak_ikut' then w.last_reason end as tidak_ikut_reason
  from (select r.student_profile_id, r.id as record_id, r.fee_paid_at, o.round_id, o.tidak_ikut_reason as open_reason, g.id as open_round_id, l.lunas,
    last.round_id as last_round_id, last.name as last_round_name, last.outcome as last_outcome, last.tidak_ikut_reason as last_reason,
    case
      when exists (select 1 from wisuda_entries h where h.student_profile_id = r.student_profile_id and h.outcome = 'hadir') then 'sudah_diwisuda'
      when r.batal_at is not null then 'batal'
      when o.round_id is null then 'menunggu'
      when o.tidak_ikut_reason is not null then 'tidak_ikut'
      when r.fee_paid_at is null then 'belum_bayar'
      when not l.lunas then 'belum_lunas'
      else 'terdaftar' end as word
    from wisuda_records r
    join student_profiles p on p.id = r.student_profile_id
    join students s on s.id = p.student_id
    cross join lateral (select exists (select 1 from student_profiles n where n.previous_profile_id = p.id) or case when s.total_fee is null then p.lunas_confirmed_at is not null else coalesce(s.outstanding_balance <= 0, false) end as lunas) l
    left join graduation_rounds g on g.closed_at is null
    left join wisuda_entries o on o.round_id = g.id and o.student_profile_id = r.student_profile_id
    left join lateral (select e.round_id, c.name, e.outcome, e.tidak_ikut_reason from wisuda_entries e join graduation_rounds c on c.id = e.round_id
      where e.student_profile_id = r.student_profile_id and c.closed_at is not null order by c.closed_at desc limit 1) last on true) w`)
