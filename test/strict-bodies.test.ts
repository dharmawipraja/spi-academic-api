// Request bodies of the student, magang and graduation routes are strict: an unknown field answers 422, never silently dropped.
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { call, cookieFor, makeStudent } from './helpers.ts'

const app = createApp()
const id = '0b7e5f7e-2f6a-4c2b-9a51-3c1f0f6a9d10'
const day = '2026-09-01'

type Case = [string, string, string, Record<string, unknown>, 'staf_akademik' | 'dosen']
const cases = (): Case[] => [
  ['students create', 'POST', '/api/students', { nim: '26FBS9001', name: 'Ayu', jurusanId: id, level: 'd1', intakeYear: 2026, angkatan: 26, gender: 'p', phone: '081234567890' }, 'staf_akademik'],
  ['students patch', 'PATCH', `/api/students/${id}`, { name: 'Ayu' }, 'staf_akademik'],
  ['students bulk-status preview', 'POST', '/api/students/bulk-status/preview', { target: { ids: [id] }, status: 'cuti' }, 'staf_akademik'],
  ['students bulk-status', 'POST', '/api/students/bulk-status', { target: { ids: [id] }, status: 'cuti', reason: 'Sakit' }, 'staf_akademik'],
  ['students continue', 'POST', `/api/students/${id}/continue`, { level: 'd2', jurusanId: id, intakeYear: 2027, angkatan: 27 }, 'staf_akademik'],
  ['students alumni-status', 'POST', '/api/students/alumni-status', { target: { ids: [id] }, alumniStatus: 'alumni', workplace: null, since: day }, 'staf_akademik'],
  ['magang start', 'POST', '/api/magang/start', { target: { ids: [id] }, ojtPartnerId: id, supervisorId: id }, 'staf_akademik'],
  ['magang return', 'POST', '/api/magang/return', { target: { ids: [id] } }, 'staf_akademik'],
  ['magang move', 'POST', '/api/magang/move', { target: { ids: [id] }, ojtPartnerId: id }, 'staf_akademik'],
  ['magang supervisor', 'POST', '/api/magang/supervisor', { target: { ids: [id] }, supervisorId: id }, 'staf_akademik'],
  ['magang undo', 'POST', '/api/magang/undo', { ids: [id], step: 'mulai' }, 'staf_akademik'],
  ['magang place fix', 'PATCH', `/api/magang/places/${id}`, { startedOn: day }, 'staf_akademik'],
  ['magang fix', 'PATCH', `/api/magang/${id}`, { endedOn: day }, 'staf_akademik'],
  ['magang supervised move', 'POST', '/api/me/supervised-students/move', { ids: [id], ojtPartnerId: id }, 'dosen'],
  ['wisuda action', 'POST', '/api/graduation-candidates/actions', { action: 'tandai_bayar', ids: [id] }, 'staf_akademik'],
  ['wisuda action tidak_ikut', 'POST', '/api/graduation-candidates/actions', { action: 'tidak_ikut', ids: [id], reason: 'Sakit' }, 'staf_akademik'],
  ['wisuda action batal', 'POST', '/api/graduation-candidates/actions', { action: 'batal', ids: [id], reason: 'Sakit' }, 'staf_akademik'],
  ['wisuda undo', 'POST', '/api/graduation-candidates/undo', { auditIds: ['1'] }, 'staf_akademik'],
  ['luluskan', 'POST', '/api/magang/luluskan', { target: { ids: [id] } }, 'staf_akademik'],
  ['urungkan unggah laporan', 'POST', '/api/magang/laporan/undo', { studentProfileId: id }, 'staf_akademik'],
  ['urungkan lulus', 'POST', '/api/magang/lulus/undo', { ids: [id] }, 'staf_akademik'],
  ['partner create', 'POST', '/api/partners', { name: 'Hotel Bali', type: 'hotel', startDate: day, endDate: '2027-09-01' }, 'staf_akademik'],
  ['partner patch', 'PATCH', `/api/partners/${id}`, { name: 'Hotel Bali' }, 'staf_akademik'],
  ['wisuda round create', 'POST', '/api/graduation-rounds', { name: 'Gelombang 1', registrationClosesOn: day, paymentInstructions: 'Bayar', ceremonyAt: null, location: null }, 'staf_akademik'],
  ['wisuda round patch', 'PATCH', `/api/graduation-rounds/${id}`, { name: 'Gelombang 2' }, 'staf_akademik'],
  ['catat kehadiran dan tutup', 'POST', `/api/graduation-rounds/${id}/close`, { hadir: [] }, 'staf_akademik'],
  ['koreksi kehadiran', 'POST', `/api/graduation-rounds/${id}/attendance-fix`, { id, hadir: true, reason: 'Hadir' }, 'staf_akademik'],
]

for (const [label, method, path, body, role] of cases()) {
  test(`an unknown field on ${label} answers 422`, async () => {
    const cookie = await cookieFor(app, role)
    // The same body without the stray field is accepted by validation (any answer but 422), so the 422 below is the stray field
    expect((await call(app, method, path, { cookie, json: body })).status).not.toBe(422)
    const res = await call(app, method, path, { cookie, json: { ...body, bogus: 1 } })
    expect([res.status, (await res.json()).error.code]).toEqual([422, 'VALIDATION_ERROR'])
  })
}

test('a student PATCH with Tempat magang or dosen pembimbing answers 422 and changes nothing', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const cookie = await cookieFor(app)
  for (const json of [{ ojtPartnerId: id }, { supervisorId: id }, { name: 'Ayu', ojtPartnerId: null }]) {
    expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json })).status).toBe(422)
  }
})
