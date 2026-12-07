import { eq, sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { seedReferenceData } from '../src/db/seed.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { appSettings } from '../src/modules/settings/schema.ts'
import { assignCertificateNumber, certificateLabel } from '../src/modules/settings/service.ts'
import { studentProfiles } from '../src/modules/students/schema.ts'
import type { Role } from '../src/types.ts'
import { call, cookieFor, makeStudent, ownerDb } from './helpers.ts'

// Pengaturan dokumen kelulusan and the running No Sertifikat (template SPI design §5)
const app = createApp()
const code = async (res: Response) => [res.status, (await res.json()).error?.code]
// Until another transaction waits on a lock this one holds
const untilBlocked = async () => {
  while (!(await db.execute(sql`select 1 from pg_locks where not granted`)).length) await new Promise((r) => setTimeout(r, 10))
}

const INPUT = {
  schoolNameId: 'Sekolah Perhotelan Internasional',
  schoolShortName: 'SPI',
  schoolNameEn: 'International Hotel School',
  licenseNumber: '321/11/2972/DT/DPMPTSP/2019',
  city: 'Denpasar',
  directorName: 'Hadi Suyatno, SE',
  headOfEducationName: 'Ni Made Rai Yeni, S.Fil.H',
  jurusanLabel: 'Perhotelan',
  programNameD1: 'Tingkat Dasar Satu Tahun',
  programNameD2: 'Tingkat Madya Dua Tahun',
  programNameD3: 'Tingkat Utama Tiga Tahun',
  nextCertificateNumber: 1,
}

test('defaults are the template values and unconfirmed', async () => {
  const res = await call(app, 'GET', '/api/settings', { cookie: await cookieFor(app, 'staf_akademik') })
  expect(res.status).toBe(200)
  const s = await res.json()
  expect(s.programNameD3).toBe('Tingkat Utama Tiga Tahun')
  expect(s.headOfEducationName).toBe('Ni Made Rai Yeni, S.Fil.H')
  expect(s.confirmedAt).toBeNull()
  expect(s).toEqual({ ...INPUT, confirmedAt: null })
})

test('admin sistem and staf akademik save; dosen and pimpinan cannot', async () => {
  const statuses: number[] = []
  for (const role of ['admin_sistem', 'staf_akademik', 'dosen', 'pimpinan'] satisfies Role[]) {
    statuses.push((await call(app, 'PUT', '/api/settings', { cookie: await cookieFor(app, role), json: { ...INPUT, directorName: `  Direktur ${role} ` } })).status)
  }
  expect(statuses).toEqual([200, 200, 403, 403])
  const s = await (await call(app, 'GET', '/api/settings', { cookie: await cookieFor(app, 'admin_sistem') })).json()
  expect(s.confirmedAt).toEqual(expect.any(String))
  expect(s.directorName).toBe('Direktur staf_akademik')

  const logs = await db.select().from(auditLogs).where(eq(auditLogs.action, 'settings.updated'))
  expect(logs).toHaveLength(2)
  // Only the keys that changed
  expect(logs.map((l) => [l.entityType, l.before, l.after])).toEqual([
    ['settings', { directorName: 'Hadi Suyatno, SE' }, { directorName: 'Direktur admin_sistem' }],
    ['settings', { directorName: 'Direktur admin_sistem' }, { directorName: 'Direktur staf_akademik' }],
  ])

  // Log Audit shows the changed keys of a settings row
  const page = await (await call(app, 'GET', '/api/audit-logs?action=settings.updated', { cookie: await cookieFor(app, 'admin_sistem') })).json()
  expect(page.items.map((i: { before: unknown; after: unknown }) => [i.before, i.after])).toEqual([
    [{ directorName: 'Direktur admin_sistem' }, { directorName: 'Direktur staf_akademik' }],
    [{ directorName: 'Hadi Suyatno, SE' }, { directorName: 'Direktur admin_sistem' }],
  ])

  const cookie = await cookieFor(app, 'staf_akademik')
  expect((await call(app, 'PUT', '/api/settings', { cookie, json: { ...INPUT, city: '   ' } })).status).toBe(422)
  expect((await call(app, 'PUT', '/api/settings', { cookie, json: { ...INPUT, city: 'x'.repeat(201) } })).status).toBe(422)
  expect((await call(app, 'PUT', '/api/settings', { cookie, json: { ...INPUT, nextCertificateNumber: 0 } })).status).toBe(422)
  const { city: _, ...noCity } = INPUT
  expect((await call(app, 'PUT', '/api/settings', { cookie, json: noCity })).status).toBe(422)
  expect((await call(app, 'GET', '/api/settings', { cookie: await cookieFor(app, 'dosen') })).status).toBe(403)
})

test('lowering the counter below a number in use is refused', async () => {
  const cookie = await cookieFor(app, 'staf_akademik')
  const { profileId } = await makeStudent({ nim: '24FBS0001', jurusan: 'FBS', level: 'd3' })
  expect((await call(app, 'PUT', '/api/settings', { cookie, json: { ...INPUT, nextCertificateNumber: 5 } })).status).toBe(200)
  expect(await db.transaction((tx) => assignCertificateNumber(tx, profileId))).toBe(5)

  expect(await code(await call(app, 'PUT', '/api/settings', { cookie, json: { ...INPUT, nextCertificateNumber: 3 } }))).toEqual([409, 'NOMOR_SERTIFIKAT_TERPAKAI'])
  expect(await code(await call(app, 'PUT', '/api/settings', { cookie, json: { ...INPUT, nextCertificateNumber: 5 } }))).toEqual([409, 'NOMOR_SERTIFIKAT_TERPAKAI'])
  const ok = await call(app, 'PUT', '/api/settings', { cookie, json: { ...INPUT, nextCertificateNumber: 6 } })
  expect(ok.status).toBe(200)
  expect((await ok.json()).nextCertificateNumber).toBe(6)

  // A save while a download is giving out number 6, not yet committed, waits for it and then sees the number in use
  const other = await makeStudent({ nim: '24FBS0002', jurusan: 'FBS', level: 'd3' })
  let res!: Promise<Response>
  await db.transaction(async (tx) => {
    expect(await assignCertificateNumber(tx, other.profileId)).toBe(6)
    res = call(app, 'PUT', '/api/settings', { cookie, json: { ...INPUT, nextCertificateNumber: 6 } })
    await untilBlocked()
  })
  expect(await code(await res)).toEqual([409, 'NOMOR_SERTIFIKAT_TERPAKAI'])
  expect((await db.select().from(appSettings))[0].nextCertificateNumber).toBe(7)
})

test('concurrent assignment gives different numbers; a second call keeps the first', async () => {
  const a = await makeStudent({ nim: '24FBS0001', jurusan: 'FBS', level: 'd3' })
  const b = await makeStudent({ nim: '24FBS0002', jurusan: 'FBS', level: 'd3' })
  // The first transaction holds its number open until the second waits on it, so the two overlap every time
  let second!: Promise<number>
  const first = db.transaction(async (tx) => {
    const n = await assignCertificateNumber(tx, a.profileId)
    second = db.transaction((tx2) => assignCertificateNumber(tx2, b.profileId))
    await untilBlocked()
    return n
  })
  const [na, nb] = await Promise.all([first, first.then(() => second)])
  expect(new Set([na, nb])).toEqual(new Set([1, 2]))
  const [row] = await db.select().from(appSettings)
  expect(row.nextCertificateNumber).toBe(3)

  expect(await db.transaction((tx) => assignCertificateNumber(tx, a.profileId))).toBe(na)
  const [after] = await db.select().from(appSettings)
  expect(after.nextCertificateNumber).toBe(3)
  const [stored] = await db.select({ n: studentProfiles.certificateNumber }).from(studentProfiles).where(eq(studentProfiles.id, a.profileId))
  expect(stored.n).toBe(na)
})

test('a settings row re-created by the seed goes on after the highest number given out', async () => {
  const a = await makeStudent({ nim: '24FBS0001', jurusan: 'FBS', level: 'd3' })
  await db.update(appSettings).set({ nextCertificateNumber: 41 })
  expect(await db.transaction((tx) => assignCertificateNumber(tx, a.profileId))).toBe(41)
  // Only the owner can remove the row (db-roles.test.ts)
  await ownerDb.delete(appSettings)
  await seedReferenceData(db)
  const [row] = await db.select().from(appSettings)
  expect([row.nextCertificateNumber, row.confirmedAt, row.directorName]).toEqual([42, null, 'Hadi Suyatno, SE'])
  // A row still there is left alone
  await db.update(appSettings).set({ nextCertificateNumber: 50 })
  await seedReferenceData(db)
  expect((await db.select().from(appSettings))[0].nextCertificateNumber).toBe(50)
})

test('certificateLabel formats as SPI', () => {
  expect(certificateLabel(2025, { schoolShortName: 'SPI' }, { angkatan: 24, level: 'd3', graduatedOn: '2026-08-10' })).toBe('2025/SPI-24/TD3/VIII/2026')
  expect(certificateLabel(7, { schoolShortName: 'SPI' }, { angkatan: 25, level: 'd1', graduatedOn: '2027-12-01' })).toBe('7/SPI-25/TD1/XII/2027')
})
