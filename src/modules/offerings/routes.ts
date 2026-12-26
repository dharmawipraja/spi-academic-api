import { createRoute, z } from '@hono/zod-openapi'
import { MyMeetingsAhead, myMeetingsAhead } from './my-meetings-ahead.ts'
import { PaginationQuery, pageSchema, sortQuery } from '../../lib/pagination.ts'
import { createRouter } from '../../lib/errors.ts'
import { IdParam, authErrors, errors, json, security, xlsxContent } from '../../lib/openapi.ts'
import { actorOf } from '../../lib/request.ts'
import { allow } from '../auth/middleware.ts'
import {
  ClassOffering, ClassOfferingDetail, ClassWeek, FillLecturersResult, LecturerOption,
  RestoredOffering, SlotKey, cancelOffering, offeringMeetings, enrollStudent, fillLecturers, getOffering, listLecturers, listOfferings, removeEnrollment, restoreOffering, setLecturers, setSlots, OFFERING_SORTS,
} from './service.ts'
import { ClassPlan, GenerateClassesResult, generateClasses, planClasses } from './generation.ts'
import { MyKrs, MyTeaching, myKrs, myTeaching } from './my-classes.ts'
import { MyAbsensi, myAbsensi } from './my-absensi.ts'
import { AttendanceStatusSchema, AttendanceSummaryRow, AttendanceView, attendanceSummary, getAttendance, saveAttendance } from './attendance.ts'
import { HHMM, Meeting, WeekMeeting, addMeeting, cancelMeeting, dosenMeetings, changeMeeting, deleteMeeting, meetingsBetween, resetMeeting, restoreMeeting } from './meetings.ts'
import { db } from '../../db/client.ts'
import { exportClass, exportOfferings } from './export.ts'
import { NilaiSheet, NilaiSheetInput, downloadedNilai, getNilaiSheet, importNilaiSheet, nilaiFileFor, nilaiImportColumns, nilaiTemplate, saveNilaiSheet } from './nilai.ts'
import { ImportSummary, uploadLimit } from '../../lib/import-routes.ts'
import { pgError } from '../../db/errors.ts'
import { readSheet, xlsxResponse } from '../../lib/spreadsheet.ts'
import type { FileMark } from '../../lib/spreadsheet.ts'
import { AppError } from '../../lib/errors.ts'

const common = { tags: ['class-offerings'], security, middleware: allow('staf_akademik') }
// Pimpinan reads the Kelas kuliah pages (owner, 2026-11-30); the services hand them read-only, and no write route lets them in
const READERS = allow('staf_akademik', 'pimpinan')
const READERS_AND_DOSEN = allow('staf_akademik', 'dosen', 'pimpinan')
const closed = { 409: errors('Semester mata kuliah ini sudah lewat (TERM_CLOSED)') }
const closedOrLulus = { 409: errors('Semester mata kuliah ini sudah lewat (TERM_CLOSED), atau mahasiswanya sudah Lulus dengan nilai kelas ini (NILAI_TERKUNCI)') }
const staleOrClosed = { 409: errors('Semester mata kuliah ini sudah lewat (TERM_CLOSED), mata kuliah dibatalkan (CLASS_CANCELLED), atau jadwal/dosennya baru diubah orang lain sejak daftar `before` dimuat (STALE_CLASS)') }

const planRoute = createRoute({
  ...common,
  method: 'get',
  path: '/plan',
  request: { query: z.object({ termId: z.uuid() }) },
  responses: { 200: { content: json(ClassPlan), description: 'Rencana mata kuliah per kelas' }, ...authErrors, 404: errors('Semester tidak ditemukan'), 422: errors('Data tidak valid') },
})

const generateRoute = createRoute({
  ...common,
  method: 'post',
  path: '/generate',
  request: {
    body: {
      content: json(z.object({
        termId: z.uuid(),
        // Every kelas of a semester in one run; SPI has a few dozen, so 200 leaves room and stops a runaway request
        cohorts: z.array(z.object({ cohortId: z.uuid(), semester: z.number().int().min(1) })).min(1).max(200)
          .refine((l) => new Set(l.map((c) => c.cohortId)).size === l.length, 'Kelas tidak boleh diulang'),
      })),
      required: true,
    },
  },
  responses: { 200: { content: json(GenerateClassesResult), description: 'Hasil pembuatan mata kuliah' }, ...authErrors, 404: errors('Semester atau kelas tidak ditemukan'), 409: errors('Belum ada semester yang berjalan (NO_ACTIVE_TERM), atau semesternya sudah lewat (TERM_CLOSED)'), 422: errors('Data tidak valid') },
})

// 1: only classes still missing a nilai, as Tutup semester lists them (SAK-14)
const Incomplete = z.enum(['1']).optional().openapi({ description: '1: hanya kelas kuliah yang nilainya belum lengkap (yang diperingatkan Tutup semester)' })

const withIncomplete = <T extends { incomplete?: '1' }>(q: T) => ({ ...q, incomplete: q.incomplete === '1' })

const listRoute = createRoute({
  ...common,
  middleware: READERS,
  method: 'get',
  path: '/',
  request: { query: PaginationQuery.extend({ termId: z.uuid(), cohortId: z.uuid().optional(), incomplete: Incomplete, ...sortQuery(OFFERING_SORTS) }) },
  responses: { 200: { content: json(pageSchema(ClassOffering).openapi('ClassOfferingPage')), description: 'Daftar mata kuliah' }, ...authErrors, 422: errors('Data tidak valid') },
})

// Registered before /{id}. Staf Akademik only, as the Mahasiswa download
const exportListRoute = createRoute({
  ...common,
  method: 'get',
  path: '/export',
  request: { query: z.object({ termId: z.uuid(), cohortId: z.uuid().optional(), incomplete: Incomplete, ...sortQuery(OFFERING_SORTS) }) },
  responses: { 200: { content: xlsxContent, description: 'Excel daftar kelas kuliah semester ini (semua halaman), sesuai filter kelas dan urutan; dinamai kelas-kuliah-<semester>.xlsx' }, ...authErrors, 404: errors('Semester tidak ditemukan (TERM_NOT_FOUND)'), 422: errors('Data tidak valid') },
})

const exportClassRoute = createRoute({
  ...common,
  method: 'get',
  path: '/{id}/export',
  request: { params: IdParam },
  responses: { 200: { content: xlsxContent, description: 'Excel satu kelas kuliah: rekap absensi dan nilai per mahasiswa; dinamai kelas-kuliah-<kode>-<kelas>.xlsx' }, ...authErrors, 404: errors('Kelas kuliah tidak ditemukan (CLASS_OFFERING_NOT_FOUND)'), 422: errors('Data tidak valid') },
})

const getRoute = createRoute({
  ...common,
  middleware: READERS_AND_DOSEN,
  method: 'get',
  path: '/{id}',
  request: { params: IdParam },
  responses: { 200: { content: json(ClassOfferingDetail), description: 'Mata kuliah beserta mahasiswanya' }, ...authErrors, 404: errors('Mata kuliah tidak ditemukan'), 422: errors('Data tidak valid') },
})

const lecturersRoute = createRoute({
  ...common,
  method: 'put',
  path: '/{id}/lecturers',
  request: {
    params: IdParam,
    body: {
      content: json(z.object({
        userIds: z.array(z.uuid()).max(10).refine((l) => new Set(l).size === l.length, 'Dosen tidak boleh diulang'),
        // The dosen the editor started from; when the class's differ (in any order), 409 STALE_CLASS. Left out: no check.
        before: z.array(z.string().max(64)).max(50).optional(),
      })),
      required: true,
    },
  },
  responses: { 200: { content: json(ClassOffering), description: 'Dosen pengampu diganti' }, 400: errors('Ada dosen pengampu yang bukan dosen aktif (NOT_A_LECTURER)'), ...authErrors, ...staleOrClosed, 404: errors('Mata kuliah tidak ditemukan'), 422: errors('Data tidak valid') },
})

const fillLecturersRoute = createRoute({
  ...common,
  method: 'post',
  path: '/fill-lecturers',
  request: { body: { content: json(z.object({ termId: z.uuid() })), required: true } },
  responses: { 200: { content: json(FillLecturersResult), description: 'Mata kuliah tanpa dosen diisi dengan dosen aktif yang terakhir mengajarnya bila mata kuliah itu masih ada di daftarnya, atau satu-satunya dosen yang punya mata kuliah itu di daftarnya: filled terisi, notFound tetap kosong (tidak ada dosen), several tetap kosong (lebih dari satu dosen)' }, ...authErrors, ...closed, 404: errors('Semester tidak ditemukan (TERM_NOT_FOUND)'), 422: errors('Data tidak valid') },
})

const slotsRoute = createRoute({
  ...common,
  method: 'put',
  path: '/{id}/slots',
  // before: the rows the editor started from; when the class's differ (in any order), 409 STALE_CLASS. Left out: no check.
  request: { params: IdParam, body: { content: json(z.object({ slots: ClassWeek, before: z.array(SlotKey).max(50).optional() })), required: true } },
  responses: { 200: { content: json(ClassOffering), description: 'Jadwal diganti' }, ...authErrors, ...staleOrClosed, 400: errors('Ruang tidak ada (ROOM_NOT_FOUND) atau sudah dinonaktifkan dan belum dipakai jadwal ini (ROOM_INACTIVE)'), 404: errors('Mata kuliah tidak ditemukan'), 422: errors('Data tidak valid') },
})

const meetingsRoute = createRoute({
  ...common,
  // A dosen sees the meetings of a mata kuliah they teach (404 otherwise), to open their absensi
  middleware: READERS_AND_DOSEN,
  method: 'get',
  path: '/{id}/meetings',
  request: { params: IdParam },
  responses: { 200: { content: json(z.object({ items: z.array(Meeting) })), description: 'Pertemuan mata kuliah ini, yang perlu dicek lebih dulu, lalu urut tanggal' }, ...authErrors, 404: errors('Mata kuliah tidak ditemukan'), 422: errors('Data tidak valid') },
})

// One meeting: the same campus-day limits as the weekly jadwal
const MeetingAt = z.object({
  date: z.iso.date(),
  startsAt: z.string().regex(HHMM),
  endsAt: z.string().regex(HHMM),
  roomId: z.uuid().nullable(),
  lecturerIds: z.array(z.uuid()).max(20),
})
const inCampusDay = <T extends z.ZodType<{ startsAt: string; endsAt: string }>>(input: T) => input
  .refine((m) => m.endsAt > m.startsAt, { message: 'Jam selesai harus setelah jam mulai', path: ['endsAt'] })
  .refine((m) => m.startsAt >= '06:00' && m.endsAt <= '22:00', { message: 'Jadwal harus di antara jam 06.00 dan 22.00', path: ['startsAt'] })
const NewMeeting = inCampusDay(MeetingAt).openapi('NewMeeting')
const MeetingInput = inCampusDay(MeetingAt.extend({
  // The meeting as the form opened it; when the meeting differs, 409 PERTEMUAN_BERUBAH and nothing is saved, so a dosen
  // pengganti or a jadwal change saved meanwhile isn't undone (SAK-48). Left out: no check
  before: z.object({
    date: z.iso.date(), startsAt: z.string().max(8), endsAt: z.string().max(8), roomId: z.uuid().nullable(),
    lecturerIds: z.array(z.uuid()).max(20), cancelledReason: z.string().max(200).nullable(),
  }).optional(),
})).openapi('MeetingInput')
const addMeetingRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/{id}/meetings',
  request: { params: IdParam, body: { content: json(NewMeeting), required: true } },
  responses: {
    201: { content: json(Meeting), description: 'Pertemuan tambahan di luar jadwal mingguan; tetap ada saat jadwal disimpan lagi' },
    ...authErrors,
    400: errors('Di luar tanggal semester (MEETING_DATE), bertumpuk dengan pertemuan lain mata kuliah ini (MEETING_OVERLAP), ruang tidak ada (ROOM_NOT_FOUND) atau sudah dinonaktifkan (ROOM_INACTIVE), atau dosen tidak aktif (NOT_A_LECTURER)'),
    404: errors('Mata kuliah tidak ditemukan'),
    409: errors('Semester sudah lewat (TERM_CLOSED) atau mata kuliah dibatalkan (CLASS_CANCELLED)'),
    422: errors('Data tidak valid'),
  },
})

const summaryRoute = createRoute({
  ...common,
  middleware: READERS,
  method: 'get',
  path: '/{id}/attendance-summary',
  request: { params: IdParam },
  responses: { 200: { content: json(z.object({ items: z.array(AttendanceSummaryRow) })), description: 'Rekap absensi per mahasiswa atas pertemuan yang sudah berlangsung' }, ...authErrors, 404: errors('Mata kuliah tidak ditemukan'), 422: errors('Data tidak valid') },
})

const cancelRoute = createRoute({
  ...common,
  method: 'post',
  path: '/{id}/cancel',
  request: { params: IdParam },
  responses: { 200: { content: json(ClassOffering), description: 'Mata kuliah dibatalkan: tidak dibuat lagi oleh Buat mata kuliah, hilang dari daftar dan KRS' }, ...authErrors, 404: errors('Mata kuliah tidak ditemukan'), ...closedOrLulus, 422: errors('Data tidak valid') },
})

const restoreRoute = createRoute({
  ...common,
  method: 'post',
  path: '/{id}/restore',
  request: { params: IdParam },
  responses: { 200: { content: json(RestoredOffering), description: 'Mata kuliah dipulihkan bersama mahasiswanya; dosen yang sudah tidak aktif dilepas (droppedLecturers)' }, ...authErrors, 404: errors('Mata kuliah tidak ditemukan'), ...closed, 422: errors('Data tidak valid') },
})

const enrollRoute = createRoute({
  ...common,
  method: 'post',
  path: '/{id}/enrollments',
  request: { params: IdParam, body: { content: json(z.object({ studentProfileId: z.uuid() })), required: true } },
  responses: {
    201: { content: json(ClassOfferingDetail), description: 'Mahasiswa ditambahkan ke mata kuliah' },
    400: errors('Mahasiswa tidak berstatus In house'), ...authErrors,
    404: errors('Mata kuliah atau mahasiswa tidak ditemukan'), 409: errors('Mahasiswa sudah terdaftar atau sudah mengambil mata kuliah ini, mata kuliah tidak ada di kurikulum programnya (COURSE_NOT_IN_KURIKULUM), mata kuliah dibatalkan (CLASS_CANCELLED), atau semesternya sudah lewat (TERM_CLOSED)'), 422: errors('Data tidak valid'),
  },
})

const unenrollRoute = createRoute({
  ...common,
  method: 'delete',
  path: '/{id}/enrollments/{enrollmentId}',
  request: { params: IdParam.extend({ enrollmentId: z.uuid() }) },
  responses: { 204: { description: 'Mahasiswa dikeluarkan dari mata kuliah' }, ...authErrors, ...closedOrLulus, 404: errors('Data KRS tidak ditemukan'), 422: errors('Data tidak valid') },
})

// Nilai: Staf Akademik on any kelas kuliah, a dosen on one they teach (404 otherwise)
const nilai = { ...common, middleware: allow('staf_akademik', 'dosen') }
const getNilaiRoute = createRoute({
  ...nilai,
  middleware: READERS_AND_DOSEN,
  method: 'get',
  path: '/{id}/nilai',
  request: { params: IdParam },
  responses: { 200: { content: json(NilaiSheet), description: 'Lembar nilai kelas kuliah: bobot, mahasiswanya dengan nilai per komponen dan nilai akhir, dan apakah bisa diisi sekarang' }, ...authErrors, 404: errors('Kelas kuliah tidak ditemukan (CLASS_OFFERING_NOT_FOUND)'), 422: errors('Data tidak valid') },
})
const saveNilaiRoute = createRoute({
  ...nilai,
  method: 'put',
  path: '/{id}/nilai',
  request: { params: IdParam, body: { content: json(NilaiSheetInput), required: true } },
  responses: {
    200: { content: json(NilaiSheet), description: 'Nilai disimpan; komponen yang tidak dikirim tetap, null mengosongkan' },
    ...authErrors,
    400: errors('Ada mahasiswa yang tidak terdaftar di kelas kuliah ini (NOT_ON_LIST), atau komponennya berbobot 0 (KOMPONEN_TIDAK_DINILAI)'),
    404: errors('Kelas kuliah tidak ditemukan (CLASS_OFFERING_NOT_FOUND)'),
    409: errors('Nilai tidak bisa diisi sekarang: dibatalkan, semester belum dimulai, atau untuk dosen sudah ditutup lebih dari 14 hari (NILAI_DITUTUP), atau mahasiswanya sudah Lulus (NILAI_TERKUNCI), atau nilai yang diubah baru disimpan orang lain sejak `before` dimuat (NILAI_BERUBAH)'),
    422: errors('Data tidak valid'),
  },
})

const nilaiTemplateRoute = createRoute({
  ...nilai,
  method: 'get',
  path: '/{id}/nilai/template',
  request: { params: IdParam },
  responses: { 200: { content: xlsxContent, description: 'Templat nilai kelas kuliah (.xlsx), berisi mahasiswanya dan nilai yang ada' }, ...authErrors, 404: errors('Kelas kuliah tidak ditemukan (CLASS_OFFERING_NOT_FOUND)'), 422: errors('Data tidak valid') },
})
const importNilaiRoute = createRoute({
  ...nilai,
  middleware: [...nilai.middleware, uploadLimit],
  method: 'post',
  path: '/{id}/nilai/import',
  request: {
    params: IdParam,
    query: z.object({ dryRun: z.literal('1').optional() }),
    body: { content: { 'multipart/form-data': { schema: z.object({ file: z.instanceof(File).openapi({ type: 'string', format: 'binary' }) }) } }, required: true },
  },
  responses: {
    200: { content: json(ImportSummary), description: 'Jumlah baris yang diimpor; dengan dryRun=1, jumlah baris yang akan diimpor dan belum ada yang disimpan' },
    ...authErrors,
    404: errors('Kelas kuliah tidak ditemukan (CLASS_OFFERING_NOT_FOUND)'),
    409: errors('Nilai tidak bisa diisi sekarang (NILAI_DITUTUP), atau data berubah saat impor berlangsung (IMPORT_CONFLICT)'),
    413: errors('File terlalu besar'),
    415: errors('Jenis file tidak diizinkan'),
    422: errors('File tidak valid; tidak ada baris yang diimpor'),
  },
})

const krsRoute = createRoute({
  tags: ['me'], security, middleware: allow('mahasiswa'),
  method: 'get',
  path: '/krs',
  responses: { 200: { content: json(MyKrs), description: 'KRS semester aktif milik mahasiswa' }, ...authErrors },
})

const meetingsAheadRoute = createRoute({
  tags: ['me'], security, middleware: allow('mahasiswa'),
  method: 'get',
  path: '/meetings-ahead',
  responses: { 200: { content: json(MyMeetingsAhead), description: 'Pertemuan mahasiswa ini hari ini (yang dibatalkan juga) dan di hari kuliah berikutnya, di kelas kuliah semester aktif yang masih diikutinya (sampai Tutup semester), dengan ruang, dosen pertemuan itu dan perubahannya dari jadwal (Beranda mahasiswa)' }, ...authErrors },
})

const absensiRoute = createRoute({
  tags: ['me'], security, middleware: allow('mahasiswa'),
  method: 'get',
  path: '/absensi',
  request: { query: z.object({ termId: z.uuid().optional().openapi({ description: 'Semesternya; tanpa ini semester aktif, atau semester terbaru mahasiswa' }) }) },
  responses: { 200: { content: json(MyAbsensi), description: 'Absensi mahasiswa ini per mata kuliah di satu semester, seperti Rekap absensi dosennya' }, ...authErrors, 422: errors('Data tidak valid') },
})

const teachingRoute = createRoute({
  tags: ['me'], security, middleware: allow('dosen'),
  method: 'get',
  path: '/teaching',
  responses: { 200: { content: json(MyTeaching), description: 'Kelas semester aktif yang diampu dosen, lalu kelas semester yang ditutup kurang dari 14 hari lalu (nilainya masih bisa diisi dosen); semester tiap kelas ada di term-nya' }, ...authErrors },
})

const myMeetingsRoute = createRoute({
  tags: ['me'], security, middleware: allow('dosen'),
  method: 'get',
  path: '/meetings',
  responses: { 200: { content: json(z.object({ items: z.array(WeekMeeting) })), description: 'Pertemuan semester aktif tempat dosen ini menjadi dosen pengganti' }, ...authErrors },
})

const teachingMeetingsRoute = createRoute({
  tags: ['me'], security, middleware: allow('dosen'),
  method: 'get',
  path: '/teaching-meetings',
  responses: { 200: { content: json(z.object({ items: z.array(WeekMeeting) })), description: 'Semua pertemuan semester aktif yang diajar dosen ini, termasuk sebagai dosen pengganti (Beranda dosen)' }, ...authErrors },
})

const lecturerListRoute = createRoute({
  tags: ['class-offerings'],
  security,
  middleware: allow('staf_akademik'),
  method: 'get',
  path: '/',
  // all=1 also lists the dosen switched off (active: false), for Perbaiki of a magang that has ended
  // courseId puts the dosen who have that mata kuliah on their list first (teaches: true)
  request: { query: PaginationQuery.extend({ search: z.string().max(200).optional(), all: z.literal('1').optional(), courseId: z.uuid().optional() }) },
  responses: { 200: { content: json(pageSchema(LecturerOption).openapi('LecturerPage')), description: 'Daftar dosen aktif; dengan all=1 juga dosen yang sudah tidak aktif' }, ...authErrors, 422: errors('Data tidak valid') },
})

export const offeringRoutes = createRouter()
  .openapi(planRoute, async (c) => c.json(await planClasses(c.req.valid('query').termId), 200))
  .openapi(generateRoute, async (c) => c.json(await generateClasses(c.req.valid('json'), actorOf(c)), 200))
  .openapi(listRoute, async (c) => c.json(await listOfferings(withIncomplete(c.req.valid('query'))), 200))
  .openapi(exportListRoute, async (c) => {
    const { file, filename } = await exportOfferings(withIncomplete(c.req.valid('query')))
    return xlsxResponse(c, file, filename) as never
  })
  .openapi(exportClassRoute, async (c) => {
    const { file, filename } = await exportClass(c.req.valid('param').id, c.get('user'), actorOf(c))
    return xlsxResponse(c, file, filename) as never
  })
  .openapi(getRoute, async (c) => c.json(await getOffering(c.req.valid('param').id, c.get('user')), 200))
  .openapi(lecturersRoute, async (c) => c.json(await setLecturers(c.req.valid('param').id, c.req.valid('json').userIds, actorOf(c), c.req.valid('json').before), 200))
  .openapi(fillLecturersRoute, async (c) => c.json(await fillLecturers(c.req.valid('json').termId, actorOf(c)), 200))
  .openapi(slotsRoute, async (c) => c.json(await setSlots(c.req.valid('param').id, c.req.valid('json').slots, actorOf(c), c.req.valid('json').before), 200))
  .openapi(enrollRoute, async (c) => c.json(await enrollStudent(c.req.valid('param').id, c.req.valid('json').studentProfileId, actorOf(c)), 201))
  .openapi(unenrollRoute, async (c) => {
    const { id, enrollmentId } = c.req.valid('param')
    await removeEnrollment(id, enrollmentId, actorOf(c))
    return c.body(null, 204)
  })
  .openapi(addMeetingRoute, async (c) => c.json(await addMeeting(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 201))
  .openapi(meetingsRoute, async (c) => c.json({ items: await offeringMeetings(c.req.valid('param').id, c.get('user')) }, 200))
  .openapi(summaryRoute, async (c) => c.json({ items: await attendanceSummary(c.req.valid('param').id) }, 200))
  .openapi(cancelRoute, async (c) => c.json(await cancelOffering(c.req.valid('param').id, actorOf(c)), 200))
  .openapi(restoreRoute, async (c) => c.json(await restoreOffering(c.req.valid('param').id, actorOf(c)), 200))
  .openapi(getNilaiRoute, async (c) => c.json(await getNilaiSheet(c.req.valid('param').id, c.get('user')), 200))
  .openapi(saveNilaiRoute, async (c) => c.json(await saveNilaiSheet(c.req.valid('param').id, c.req.valid('json'), c.get('user'), actorOf(c)), 200))
  .openapi(nilaiTemplateRoute, async (c) => {
    const { file, filename } = await nilaiTemplate(c.req.valid('param').id, c.get('user'), actorOf(c))
    return xlsxResponse(c, file, filename) as never
  })
  .openapi(importNilaiRoute, async (c) => {
    const { id } = c.req.valid('param')
    const user = c.get('user')
    let mark: FileMark | undefined
    const rows = await readSheet(c.req.valid('form').file, await nilaiImportColumns(id, user), (m) => { nilaiFileFor(id)(m); mark = m })
    const outcome = await importNilaiSheet(id, rows, user, actorOf(c), c.req.valid('query').dryRun === '1', downloadedNilai(mark)).catch((err) => {
      const { code } = pgError(err)
      throw code === '23505' || code === '23503' || code === '40P01' ? new AppError(409, 'IMPORT_CONFLICT', 'Data berubah saat impor berlangsung. Unggah ulang file.') : err
    })
    return c.json({ imported: outcome.imported }, 200)
  })

export const lecturerRoutes = createRouter().openapi(lecturerListRoute, async (c) => c.json(await listLecturers(c.req.valid('query')), 200))

export const meRoutes = createRouter()
  .openapi(meetingsAheadRoute, async (c) => c.json(await myMeetingsAhead(c.get('user').id), 200))
  .openapi(absensiRoute, async (c) => c.json(await myAbsensi(c.get('user').id, c.req.valid('query').termId), 200))
  .openapi(myMeetingsRoute, async (c) => c.json({ items: await dosenMeetings(db, c.get('user').id, true) }, 200))
  .openapi(teachingMeetingsRoute, async (c) => c.json({ items: await dosenMeetings(db, c.get('user').id) }, 200))
  .openapi(krsRoute, async (c) => c.json(await myKrs(c.get('user').id), 200))
  .openapi(teachingRoute, async (c) => c.json(await myTeaching(c.get('user').id), 200))

// The Kalender: a range of at most six weeks (from and to inclusive), so one request stays small
const DAY_MS = 24 * 60 * 60 * 1000
const MeetingRange = z.object({ termId: z.uuid(), from: z.iso.date(), to: z.iso.date() })
  .refine((q) => q.to >= q.from && Date.parse(q.to) - Date.parse(q.from) <= 41 * DAY_MS, { message: 'Rentang tanggal paling lama enam minggu', path: ['to'] })
const meetingWeekRoute = createRoute({
  tags: ['class-meetings'],
  security,
  middleware: READERS,
  method: 'get',
  path: '/',
  request: { query: MeetingRange },
  responses: { 200: { content: json(z.object({ items: z.array(WeekMeeting) })), description: 'Pertemuan semua mata kuliah semester ini pada rentang tanggal; yang dipindah muncul di tanggal asal dan tanggal barunya' }, ...authErrors, 422: errors('Data tidak valid') },
})

const meeting = { tags: ['class-meetings'], security, middleware: allow('staf_akademik') }
const meetingErrors = { ...authErrors, 404: errors('Pertemuan tidak ditemukan (MEETING_NOT_FOUND)'), 409: errors('Semester sudah lewat (TERM_CLOSED) atau mata kuliah dibatalkan (CLASS_CANCELLED)'), 422: errors('Data tidak valid') }
const done = (description: string) => ({ 200: { content: json(Meeting), description } })

const changeMeetingRoute = createRoute({
  ...meeting,
  method: 'patch',
  path: '/{id}',
  request: { params: IdParam, body: { content: json(MeetingInput), required: true } },
  responses: { ...done('Pertemuan diubah'), ...meetingErrors, 409: errors('Semester sudah lewat (TERM_CLOSED), mata kuliah dibatalkan (CLASS_CANCELLED), atau pertemuan ini baru diubah orang lain sejak `before` dimuat (PERTEMUAN_BERUBAH)'), 400: errors('Di luar tanggal semester (MEETING_DATE), bertumpuk dengan pertemuan lain mata kuliah ini (MEETING_OVERLAP), ruang tidak ada (ROOM_NOT_FOUND) atau sudah dinonaktifkan dan bukan ruang pertemuan ini (ROOM_INACTIVE), atau dosen tidak aktif (NOT_A_LECTURER)') },
})
const cancelMeetingRoute = createRoute({
  ...meeting,
  method: 'post',
  path: '/{id}/cancel',
  request: { params: IdParam, body: { content: json(z.object({ reason: z.string().trim().min(1).max(200) })), required: true } },
  responses: { ...done('Pertemuan dibatalkan'), ...meetingErrors },
})
const restoreMeetingRoute = createRoute({ ...meeting, method: 'post', path: '/{id}/restore', request: { params: IdParam }, responses: { ...done('Pertemuan tidak jadi dibatalkan'), ...meetingErrors, 400: errors('Bertumpuk dengan pertemuan lain mata kuliah ini (MEETING_OVERLAP)') } })
const resetMeetingRoute = createRoute({
  ...meeting,
  method: 'post',
  path: '/{id}/reset',
  request: { params: IdParam },
  responses: { ...done('Pertemuan kembali mengikuti jadwal mingguan'), ...meetingErrors, 400: errors('Bertumpuk dengan pertemuan lain mata kuliah ini (MEETING_OVERLAP)'), 409: errors('Harinya sudah tidak ada di jadwal mingguan (MEETING_NO_ROW), semester sudah lewat atau mata kuliah dibatalkan') },
})
const deleteMeetingRoute = createRoute({
  ...meeting,
  method: 'delete',
  path: '/{id}',
  request: { params: IdParam },
  responses: { 204: { description: 'Pertemuan dihapus dan tidak dibuat lagi saat jadwal disimpan' }, ...meetingErrors, 409: errors('Pertemuan sudah ada absensinya (MEETING_HAS_ATTENDANCE) atau Materi Pokok, Metode Pembelajaran, atau Catatannya (MEETING_HAS_MATERI), semester sudah lewat atau mata kuliah dibatalkan') },
})

// Absensi: Staf Akademik on any meeting, a dosen on a meeting they are a dosen of (404 otherwise)
const attendance = { tags: ['class-meetings'], security, middleware: allow('staf_akademik', 'dosen') }
const getAttendanceRoute = createRoute({
  ...attendance,
  middleware: READERS_AND_DOSEN,
  method: 'get',
  path: '/{id}/attendance',
  request: { params: IdParam },
  responses: { 200: { content: json(AttendanceView), description: 'Absensi pertemuan: daftar mahasiswa dengan statusnya, Materi Pokok, Metode Pembelajaran, Catatan, dan apakah bisa diisi sekarang' }, ...authErrors, 404: errors('Pertemuan tidak ditemukan (MEETING_NOT_FOUND)'), 422: errors('Data tidak valid') },
})
const saveAttendanceRoute = createRoute({
  ...attendance,
  method: 'put',
  path: '/{id}/attendance',
  request: {
    params: IdParam,
    body: { content: json(z.object({ materi: z.string().max(1000).nullable().optional(), metode: z.string().max(200).nullable().optional(), catatan: z.string().max(1000).nullable().optional(), statuses: z.array(z.object({ studentProfileId: z.uuid(), status: AttendanceStatusSchema.nullable() })).max(200) })), required: true },
  },
  responses: {
    200: { content: json(AttendanceView), description: 'Absensi disimpan; yang tidak dikirim (mahasiswa, materi, metode, catatan) tetap, null mengosongkan' },
    ...authErrors,
    400: errors('Ada mahasiswa yang tidak terdaftar di pertemuan ini (NOT_ON_LIST), atau hasilnya terisi tanpa Materi Pokok atau Metode Pembelajaran (MATERI_METODE_REQUIRED)'),
    404: errors('Pertemuan tidak ditemukan (MEETING_NOT_FOUND)'),
    409: errors('Semester sudah lewat (TERM_CLOSED) atau belum dimulai (TERM_NOT_STARTED), mata kuliah dibatalkan (CLASS_CANCELLED), pertemuan dibatalkan (MEETING_CANCELLED) atau belum berlangsung (MEETING_NOT_HELD)'),
    422: errors('Data tidak valid'),
  },
})

export const meetingRoutes = createRouter()
  .openapi(getAttendanceRoute, async (c) => c.json(await getAttendance(c.req.valid('param').id, c.get('user')), 200))
  .openapi(saveAttendanceRoute, async (c) => c.json(await saveAttendance(c.req.valid('param').id, c.req.valid('json'), c.get('user'), actorOf(c)), 200))
  .openapi(meetingWeekRoute, async (c) => {
    const { termId, from, to } = c.req.valid('query')
    return c.json({ items: await meetingsBetween(db, termId, from, to) }, 200)
  })
  .openapi(changeMeetingRoute, async (c) => c.json(await changeMeeting(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(cancelMeetingRoute, async (c) => c.json(await cancelMeeting(c.req.valid('param').id, c.req.valid('json').reason, actorOf(c)), 200))
  .openapi(restoreMeetingRoute, async (c) => c.json(await restoreMeeting(c.req.valid('param').id, actorOf(c)), 200))
  .openapi(resetMeetingRoute, async (c) => c.json(await resetMeeting(c.req.valid('param').id, actorOf(c)), 200))
  .openapi(deleteMeetingRoute, async (c) => {
    await deleteMeeting(c.req.valid('param').id, actorOf(c))
    return c.body(null, 204)
  })
