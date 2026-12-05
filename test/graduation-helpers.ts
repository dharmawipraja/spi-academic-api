import { randomUUID } from 'node:crypto'
import type { OpenAPIHono } from '@hono/zod-openapi'
import { and, eq, isNull } from 'drizzle-orm'
import { db } from '../src/db/client.ts'
import { graduationRounds, wisudaEntries, wisudaRecords } from '../src/modules/graduation/schema.ts'
import type { LulusVia } from '../src/modules/graduation/schema.ts'
import type { RoundInput } from '../src/modules/graduation/rounds.ts'
import { EXAM_WEIGHTS } from '../src/modules/magang/grades.ts'
import type { Exam } from '../src/modules/magang/grades.ts'
import { examGrades, latestMagang, magang, tugasAkhir } from '../src/modules/magang/schema.ts'
import { COMPONENTS, scoreKey } from '../src/modules/offerings/nilai-math.ts'
import type { Component } from '../src/modules/offerings/nilai-math.ts'
import { insertMagang } from '../src/modules/magang/service.ts'
import { witaDate } from '../src/lib/time.ts'
import type { AppEnv } from '../src/types.ts'
import { call, makeDosen, makePartner, profileOf, setStatus } from './helpers.ts'

// A round written straight to the database, open unless `closed`. It takes in no waiting student (opening one through the
// API does).
export async function makeRound(over: Partial<RoundInput> & { closed?: boolean } = {}) {
  const { closed, ceremonyAt, ...rest } = over
  const [round] = await db
    .insert(graduationRounds)
    .values({ name: 'Gelombang 1 · 2027', registrationClosesOn: '2027-03-31', paymentInstructions: 'Rp 1.500.000 ke BCA 123', ...rest, ceremonyAt: ceremonyAt ? new Date(ceremonyAt) : null, closedAt: closed ? new Date() : null })
    .returning()
  return round
}

/**
 * A wisuda record written straight to the database as facts, made by Luluskan unless `via` says otherwise. With
 * `roundId`, its entry there: Tidak ikut with `tidakIkut`, and in a closed gelombang the `outcome` it ended as (Hadir
 * carries the fee tick, as closing requires). `batal` is Batal wisuda. With `laporanOn`, a finished magang whose laporan
 * came in that day (which decides the gelombang a student joins); without it there is none, as tests that need the
 * upload itself upload it.
 */
export async function makeCandidate(opts: {
  profileId: string; roundId?: string | null; feePaid?: boolean; tidakIkut?: string; outcome?: 'hadir' | 'tidak_hadir' | 'tidak_ikut'; batal?: string; via?: LulusVia; laporanOn?: string
}) {
  if (opts.laporanOn) {
    const dosen = (await makeDosen()).id
    const id = await insertMagang(db, { profileId: opts.profileId, supervisorId: dosen, partnerId: (await makePartner(`Hotel ${randomUUID().slice(0, 8)}`)).id, startedOn: opts.laporanOn, endedOn: opts.laporanOn, endedAs: 'kembali' })
    await db.update(magang).set({
      laporanDriveId: `drive-${id}`, laporanName: 'laporan.pdf', laporanReceivedOn: opts.laporanOn, laporanReceivedAt: new Date(`${opts.laporanOn}T12:00:00+08:00`),
    }).where(eq(magang.id, id))
    // The nilai ujian laporan magang passed, as Luluskan needs
    await gradeAll(opts.profileId, 'ujian_laporan', 80)
  }
  if ((await profileOf(opts.profileId)).status !== 'lulus') await setStatus(opts.profileId, 'lulus')
  const now = new Date()
  const [record] = await db
    .insert(wisudaRecords)
    .values({ studentProfileId: opts.profileId, lulusVia: opts.via ?? 'luluskan', feePaidAt: opts.feePaid || opts.outcome === 'hadir' ? now : null, batalReason: opts.batal ?? null, batalAt: opts.batal ? now : null })
    .returning()
  if (opts.roundId) {
    const tidakIkutReason = opts.tidakIkut ?? (opts.outcome === 'tidak_ikut' ? 'Tidak ikut' : null)
    await db.insert(wisudaEntries).values({ roundId: opts.roundId, studentProfileId: opts.profileId, joinedAt: now, tidakIkutReason, outcome: opts.outcome ?? null })
  }
  return record
}

/** Catat kehadiran dan tutup with everyone who can be Hadir marked Hadir (every Terdaftar student) */
export async function closeAllHadir(app: OpenAPIHono<AppEnv>, cookie: string, roundId: string): Promise<Response> {
  const sheet = await call(app, 'GET', `/api/graduation-rounds/${roundId}/attendance`, { cookie })
  if (sheet.status !== 200) return sheet
  const { rows } = (await sheet.json()) as { rows: { id: string; canAttend: boolean }[] }
  return call(app, 'POST', `/api/graduation-rounds/${roundId}/close`, { cookie, json: { hadir: rows.filter((r) => r.canAttend).map((r) => r.id) } })
}

/**
 * Every grader of the exam scored `parts` (one number for all five, or each part), written straight to the database: the
 * ujian laporan on the entry's counted magang (latest_magang), its pembimbing the magang's dosen pembimbing; the tugas
 * akhir on the entry's tugas_akhir row, which must exist, with a new dosen as its pembimbing. Two new dosen are penguji 1
 * and 2. The weights are frozen as the first saved part freezes them; graders already there are replaced.
 */
export async function gradeAll(profileId: string, exam: Exam, parts: number | Record<Component, number>): Promise<void> {
  const scores = Object.fromEntries(COMPONENTS.map((c) => [scoreKey(c), String(typeof parts === 'number' ? parts : parts[c])]))
  const w = EXAM_WEIGHTS[exam]
  const weights = { weightKehadiran: w.kehadiran, weightTugas: w.tugas, weightSikap: w.sikap, weightPraktik: w.praktik, weightUjian: w.ujian }
  const newDosen = async () => (await makeDosen()).id
  if (exam === 'ujian_laporan') {
    const [{ magangId }] = await db.select({ magangId: latestMagang.magangId }).from(latestMagang).where(eq(latestMagang.studentProfileId, profileId))
    await db.delete(examGrades).where(eq(examGrades.magangId, magangId!))
    await db.update(magang).set(weights).where(and(eq(magang.id, magangId!), isNull(magang.weightKehadiran)))
    await db.insert(examGrades).values([
      { exam, magangId, role: 'pembimbing', dosenId: null, ...scores },
      { exam, magangId, role: 'penguji_1', dosenId: await newDosen(), ...scores },
      { exam, magangId, role: 'penguji_2', dosenId: await newDosen(), ...scores },
    ])
  } else {
    const [{ id: tugasAkhirId }] = await db.select({ id: tugasAkhir.id }).from(tugasAkhir).where(eq(tugasAkhir.studentProfileId, profileId))
    await db.delete(examGrades).where(eq(examGrades.tugasAkhirId, tugasAkhirId))
    await db.update(tugasAkhir).set(weights).where(and(eq(tugasAkhir.id, tugasAkhirId), isNull(tugasAkhir.weightKehadiran)))
    await db.insert(examGrades).values([
      { exam, tugasAkhirId, role: 'pembimbing', dosenId: await newDosen(), ...scores },
      { exam, tugasAkhirId, role: 'penguji_1', dosenId: await newDosen(), ...scores },
      { exam, tugasAkhirId, role: 'penguji_2', dosenId: await newDosen(), ...scores },
    ])
  }
}

/** The nilai ujian laporan magang passed on the entry's counted magang (every grader 80), written straight to the database */
export const passNilai = (profileId: string): Promise<void> => gradeAll(profileId, 'ujian_laporan', 80)

/** A D3 entry's tugas akhir in and passed, written straight to the database: a document, and its three dosen at 80 */
export async function passTugasAkhir(profileId: string): Promise<void> {
  const values = { driveId: `drive-ta-${profileId}`, name: 'tugas-akhir.pdf', receivedOn: witaDate(new Date()), receivedAt: new Date() }
  await db.insert(tugasAkhir).values({ studentProfileId: profileId, ...values }).onConflictDoUpdate({ target: tugasAkhir.studentProfileId, set: values })
  await gradeAll(profileId, 'tugas_akhir', 80)
}
