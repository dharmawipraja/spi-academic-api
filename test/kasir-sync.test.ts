import { expect, test, vi } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { students } from '../src/modules/students/schema.ts'
import { kasirSyncedAt, syncKasir } from '../src/modules/kasir/service.ts'
import { logger } from '../src/lib/logger.ts'
import { call, cookieFor, makeStudent } from './helpers.ts'
import { fakeKasir } from './fake-kasir.ts'
import { defined } from '../src/lib/test-support.ts'

const KASIR_TWICE = 'NIM ini tercatat lebih dari sekali di kasir, jadi angka pembayarannya belum bisa dipakai. Minta kasir merapikan datanya dulu.'

const app = createApp()
const KASIR_MINUS = 'Kasir mencatat angka minus untuk NIM ini, jadi angka pembayarannya belum bisa dipakai. Minta kasir membetulkannya dulu.'
const account = (nim: string, totalFee: number, paidAmount: number) => ({ nim, name: `Nama ${nim}`, totalFee, paidAmount })
const row = async (studentId: string) => (await db.select().from(students).where(eq(students.id, studentId)))[0]
const withFigures = async (nim: string, totalFee: number, paidAmount: number) => {
  const s = await makeStudent({ nim, jurusan: 'FBS', level: 'd1' })
  await db.update(students).set({ totalFee, paidAmount }).where(eq(students.id, s.studentId))
  return s
}

test("sync copies kasir's figures onto matching students", async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1001', 20_000_000, 5_000_000)]
  expect(await syncKasir()).toBe(true)
  expect(await row(s.studentId)).toMatchObject({ totalFee: 20_000_000, paidAmount: 5_000_000, balanceUpdatedAt: expect.any(Date) })
  expect(kasirSyncedAt()).toBeInstanceOf(Date)
})

test('Total bayar 0 in kasir is belum diisi', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1001', 0, 3_000_000)]
  await syncKasir()
  expect(await row(s.studentId)).toMatchObject({ totalFee: null, paidAmount: 3_000_000 })
})

// Enough students with figures that one leaving kasir is under 5% of them, as at SPI (a few hundred)
const listedMany = async (n: number) => {
  const nims = Array.from({ length: n }, (_, i) => `26FBS3${String(i).padStart(3, '0')}`)
  for (const nim of nims) await withFigures(nim, 1000, 500)
  return nims.map((nim) => account(nim, 1000, 500))
}

test("a student kasir doesn't have loses their figures", async () => {
  const listed = await listedMany(20)
  const s = await withFigures('26FBS1001', 1000, 500)
  fakeKasir.configured = true
  fakeKasir.accounts = listed
  await syncKasir()
  expect(await row(s.studentId)).toMatchObject({ totalFee: null, paidAmount: null })
})

test('the guard trips on either limit: 4 of 60 is under 10 students but over 5% (owner, 2026-12-09)', async () => {
  const listed = await listedMany(56)
  const left = []
  for (let i = 0; i < 4; i++) left.push(await withFigures(`26FBS20${String(i).padStart(2, '0')}`, 1000, 500))
  fakeKasir.configured = true
  fakeKasir.accounts = listed
  expect(await syncKasir()).toBe(true)
  for (const s of left) expect(await row(s.studentId)).toMatchObject({ totalFee: 1000, paidAmount: 500 })
})

test('a short answer that would blank many students keeps their figures (audit 2026-12-08)', async () => {
  const kept = []
  for (let i = 0; i < 12; i++) kept.push(await withFigures(`26FBS20${String(i).padStart(2, '0')}`, 1000, 500))
  const listed = await withFigures('26FBS1001', 1000, 500)
  fakeKasir.configured = true
  // A run that lists everyone first, so the run below is the first short one
  fakeKasir.accounts = [...kept.map((_, i) => account(`26FBS20${String(i).padStart(2, '0')}`, 1000, 500)), account('26FBS1001', 1000, 500)]
  expect(await syncKasir()).toBe(true)
  const error = vi.spyOn(logger, 'error')
  const warn = vi.spyOn(logger, 'warn')
  const message = 'kasir left out many students who have figures; their figures are kept'
  fakeKasir.accounts = [account('26FBS1001', 2000, 700)]
  expect(await syncKasir()).toBe(true)
  for (const s of kept) expect(await row(s.studentId)).toMatchObject({ totalFee: 1000, paidAmount: 500 })
  // The students kasir does list still get their figures
  expect(await row(listed.studentId)).toMatchObject({ totalFee: 2000, paidAmount: 700 })
  // An error line, so one Sentry issue; while kasir keeps answering short, the runs every 15 minutes only warn
  expect(error).toHaveBeenCalledWith({ blanked: 12, withFigures: 13 }, message)
  expect(await syncKasir()).toBe(true)
  expect(error.mock.calls.filter((c) => c[1] === message)).toHaveLength(1)
  expect(warn).toHaveBeenCalledWith({ blanked: 12, withFigures: 13 }, message)
  error.mockRestore()
  warn.mockRestore()
})

test('an unchanged student is not written', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1001', 1000, 500)]
  await syncKasir()
  const first = defined(await row(s.studentId))
  await syncKasir()
  const second = defined(await row(s.studentId))
  expect(second.balanceUpdatedAt).toEqual(first.balanceUpdatedAt)
})

test('a failing kasir changes nothing', async () => {
  const s = await withFigures('26FBS1001', 1000, 500)
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1001', 9999, 9999)]
  await syncKasir()
  const before = kasirSyncedAt()
  fakeKasir.down = true
  expect(await syncKasir()).toBe(false)
  expect(await row(s.studentId)).toMatchObject({ totalFee: 9999, paidAmount: 9999 })
  expect(kasirSyncedAt()).toBe(before)
})

test('not set up, sync does nothing', async () => {
  const s = await withFigures('26FBS1001', 1000, 500)
  expect(await syncKasir()).toBe(false)
  expect(await row(s.studentId)).toMatchObject({ totalFee: 1000, paidAmount: 500 })
  expect(fakeKasir.calls).toBe(0)
})

test('a negative amount from kasir leaves that student alone', async () => {
  const a = await withFigures('26FBS1001', 1000, 500)
  const b = await withFigures('26FBS1002', 1000, 500)
  const c = await withFigures('26FBS1003', 1000, 500)
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1001', 2000, -1000), account('26FBS1002', 3000, 700), account('26FBS1003', -1000, 500)]
  const warn = vi.spyOn(logger, 'warn')
  const error = vi.spyOn(logger, 'error')
  expect(await syncKasir()).toBe(true)
  expect(await row(a.studentId)).toMatchObject({ totalFee: 1000, paidAmount: 500 })
  expect(await row(c.studentId)).toMatchObject({ totalFee: 1000, paidAmount: 500 })
  expect(await row(b.studentId)).toMatchObject({ totalFee: 3000, paidAmount: 700 })
  // One warn line a run with the count and no NIMs, and no error line for a row the database would refuse
  expect(warn).toHaveBeenCalledWith({ count: 2 }, expect.any(String))
  expect(error).not.toHaveBeenCalled()
  vi.restoreAllMocks()
})

test('a sync waits out a share-locked student without deadlocking', async () => {
  // The sync goes in NIM order: B (earlier) is updated while A (later) is still locked, so no update waits on another inside one transaction
  const a = await withFigures('26FBS1002', 1000, 500)
  const b = await withFigures('26FBS1001', 1000, 500)
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1002', 2000, 100), account('26FBS1001', 3000, 700)]
  let sync: Promise<boolean> | undefined
  await db.transaction(async (tx) => {
    await tx.select({ id: students.id }).from(students).where(eq(students.id, a.studentId)).for('share')
    sync = syncKasir()
    await new Promise((r) => setTimeout(r, 200))
    expect(await row(b.studentId)).toMatchObject({ totalFee: 3000, paidAmount: 700 })
    expect(await row(a.studentId)).toMatchObject({ totalFee: 1000, paidAmount: 500 })
  })
  expect(await sync).toBe(true)
  expect(await row(a.studentId)).toMatchObject({ totalFee: 2000, paidAmount: 100 })
})

test("a NIM changed while the sync runs doesn't get the old NIM's figures", async () => {
  const s = await withFigures('26FBS1001', 1000, 500)
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1001', 2000, 100), account('26FBS1002', 3000, 700)]
  let sync: Promise<boolean> | undefined
  await db.transaction(async (tx) => {
    // What a NIM edit writes, held open until the sync, which read the old NIM, waits on the row
    await tx.update(students).set({ nim: '26FBS1002', totalFee: 3000, paidAmount: 700 }).where(eq(students.id, s.studentId))
    sync = syncKasir()
    while (!(await db.execute(sql`select 1 from pg_locks where not granted`)).length) await new Promise((r) => setTimeout(r, 10))
  })
  expect(await sync).toBe(true)
  expect(await row(s.studentId)).toMatchObject({ nim: '26FBS1002', totalFee: 3000, paidAmount: 700 })
})

test('a NIM kasir lists twice keeps the last good figures', async () => {
  const a = await withFigures('26FBS1001', 1000, 500)
  const b = await withFigures('26FBS1002', 1000, 500)
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1001', 2000, 100), account(' 26fbs1001 ', 5000, 900), account('26FBS1002', 3000, 700)]
  expect(await syncKasir()).toBe(true)
  expect(await row(a.studentId)).toMatchObject({ totalFee: 1000, paidAmount: 500 })
  expect(await row(b.studentId)).toMatchObject({ totalFee: 3000, paidAmount: 700 })
})

test('lookup answers found, missing, ambiguous and unavailable', async () => {
  const cookie = await cookieFor(app)
  const get = async (nim: string) => (await call(app, 'GET', `/api/kasir-accounts?nim=${nim}`, { cookie })).json()
  expect(await get('26FBS1001')).toEqual({ status: 'unavailable', message: 'Kasir belum diatur' })
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1001', 0, 3000), account('26FBS1002', 2000, 500)]
  expect(await get('26fbs1002')).toEqual({ status: 'found', nim: '26FBS1002', name: 'Nama 26FBS1002', totalFee: 2000, paidAmount: 500 })
  expect(await get('26fbs1001')).toMatchObject({ status: 'found', totalFee: null, paidAmount: 3000 })
  expect(await get('26FBS7777')).toEqual({ status: 'missing' })
  // A minus amount makes the row unusable, as the sync treats it (SAK-83)
  fakeKasir.accounts.push(account('26FBS1003', 1000, -200))
  expect(await get('26FBS1003')).toEqual({ status: 'unusable', nim: '26FBS1003', name: 'Nama 26FBS1003', message: KASIR_MINUS })
  // Listed twice is not the same as not in kasir: staff need kasir to fix its data, not to add the student
  fakeKasir.accounts.push(account(' 26fbs1002', 2000, 900))
  expect(await get('26FBS1002')).toEqual({ status: 'ambiguous', message: KASIR_TWICE })
  fakeKasir.down = true
  expect(await get('26FBS1001')).toEqual({ status: 'unavailable', message: 'Kasir tidak bisa dihubungi' })
})

test('only Staf Akademik can look up', async () => {
  const res = await call(app, 'GET', '/api/kasir-accounts?nim=26FBS1001', { cookie: await cookieFor(app, 'dosen') })
  expect(res.status).toBe(403)
})

test('the student summary carries kasirSyncedAt', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1001', 1000, 500)]
  const before = Date.now()
  await syncKasir()
  const res = await call(app, 'GET', `/api/students/${s.profileId}`, { cookie: await cookieFor(app) })
  const body = await res.json()
  expect(body.kasirSyncedAt).toBe(kasirSyncedAt()!.toISOString())
  expect(new Date(body.kasirSyncedAt).getTime()).toBeGreaterThanOrEqual(before)
})

// The payment card shows "salinan terakhir" instead of the sync time for a student the last run left alone (SAK-52)
test('a student the last sync skipped says why; the next good run clears it', async () => {
  const negative = await withFigures('26FBS1001', 1000, 500)
  const twice = await withFigures('26FBS1002', 1000, 500)
  const fine = await withFigures('26FBS1003', 1000, 500)
  const cookie = await cookieFor(app)
  const skipped = async (profileId: string) => (await (await call(app, 'GET', `/api/students/${profileId}`, { cookie })).json()).kasirSkipped
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1001', 2000, -500_000), account('26FBS1002', 2000, 100), account('26fbs1002', 3000, 200), account('26FBS1003', 2000, 700)]
  expect(await syncKasir()).toBe(true)
  expect([await skipped(negative.profileId), await skipped(twice.profileId), await skipped(fine.profileId)]).toEqual(['negative', 'ambiguous', null])
  fakeKasir.accounts = [account('26FBS1001', 2000, 500_000), account('26FBS1002', 2000, 100), account('26FBS1003', 2000, 700)]
  expect(await syncKasir()).toBe(true)
  expect([await skipped(negative.profileId), await skipped(twice.profileId), await skipped(fine.profileId)]).toEqual([null, null, null])
})

test('students a short answer left out are marked kept', async () => {
  const kept = []
  for (let i = 0; i < 12; i++) kept.push(await withFigures(`26FBS20${String(i).padStart(2, '0')}`, 1000, 500))
  const listed = await withFigures('26FBS1001', 1000, 500)
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1001', 2000, 700)]
  vi.spyOn(logger, 'error').mockImplementation(() => {})
  expect(await syncKasir()).toBe(true)
  vi.restoreAllMocks()
  const cookie = await cookieFor(app)
  const skipped = async (profileId: string) => (await (await call(app, 'GET', `/api/students/${profileId}`, { cookie })).json()).kasirSkipped
  expect([await skipped(defined(kept[0]).profileId), await skipped(listed.profileId)]).toEqual(['kept', null])
})
