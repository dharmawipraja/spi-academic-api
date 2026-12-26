import { expect, test, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { logger } from '../src/lib/logger.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { DRIVE_ID_TEXT } from '../src/modules/audit/service.ts'
import { insertMagang } from '../src/modules/magang/service.ts'
import { partners } from '../src/modules/partners/schema.ts'
import { mapNameRace } from '../src/modules/partners/service.ts'
import { call, cookieFor, makeDosen, makePartner, makeStudent } from './helpers.ts'
import { fakeDrive, fakeDriveClient } from './fake-drive.ts'
import { firstRow } from '../src/lib/rows.ts'

const app = createApp()
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const mulia = { name: ' Hotel Mulia Bali ', type: 'hotel', startDate: '2026-01-01', endDate: '2027-12-31' }

const add = async (cookie: string, json: object = mulia) => (await call(app, 'POST', '/api/partners', { cookie, json })).json()
const sendMou = (cookie: string, id: string, file = new File([PDF], 'mou.pdf')) => {
  const body = new FormData()
  body.set('file', file)
  return Promise.resolve(app.request(`/api/partners/${id}/mou`, { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: cookie }, body }))
}

test('Staf Akademik adds partners, sees them by name and changes them', async () => {
  const cookie = await cookieFor(app)
  const hotel = await add(cookie)
  expect(hotel).toMatchObject({ name: 'Hotel Mulia Bali', type: 'hotel', startDate: '2026-01-01', endDate: '2027-12-31', mou: null })
  await add(cookie, { name: 'Bebek Tepi Sawah', type: 'restaurant', startDate: '2026-03-01', endDate: '2026-03-01' })
  const list = await (await call(app, 'GET', '/api/partners', { cookie })).json()
  expect(list.items.map((p: { name: string }) => p.name)).toEqual(['Bebek Tepi Sawah', 'Hotel Mulia Bali'])
  const second = await (await call(app, 'GET', '/api/partners?pageSize=1&page=2', { cookie })).json()
  expect(second).toMatchObject({ items: [{ name: 'Hotel Mulia Bali' }], page: 2, pageSize: 1, total: 2 })

  const patched = await call(app, 'PATCH', `/api/partners/${hotel.id}`, { cookie, json: { endDate: '2028-12-31' } })
  expect(await patched.json()).toMatchObject({ name: 'Hotel Mulia Bali', endDate: '2028-12-31' })
  const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'partner.updated'))
  expect(log).toMatchObject({ entityId: hotel.id, before: { endDate: '2027-12-31' }, after: { endDate: '2028-12-31' } })
})

test('a wrong type or date is refused, and the MoU cannot end before it starts', async () => {
  const cookie = await cookieFor(app)
  const post = (over: object) => call(app, 'POST', '/api/partners', { cookie, json: { ...mulia, ...over } })
  expect((await post({ type: 'kafe' })).status).toBe(422)
  expect((await post({ startDate: '01/01/2026' })).status).toBe(422)
  expect((await post({ name: '  ' })).status).toBe(422)
  const backwards = await post({ endDate: '2025-12-31' })
  expect([backwards.status, (await backwards.json()).error.code]).toEqual([400, 'PARTNER_TERM_INVALID'])
  // An edit is checked against the date it leaves alone
  const p = await add(cookie)
  expect((await call(app, 'PATCH', `/api/partners/${p.id}`, { cookie, json: { startDate: '2028-01-01' } })).status).toBe(400)
  expect((await call(app, 'PATCH', '/api/partners/0b7e5f7e-2f6a-4c2b-9a51-3c1f0f6a9d10', { cookie, json: { name: 'X' } })).status).toBe(404)
})

test('the MoU goes to Google Drive, and uploading again replaces it', async () => {
  const cookie = await cookieFor(app)
  const p = await add(cookie)
  const res = await sendMou(cookie, p.id)
  expect(res.status).toBe(200)
  const name = 'MoU - Hotel Mulia Bali (2026-01-01 sd 2027-12-31).pdf'
  expect((await res.json()).mou).toEqual({ name, url: `/api/partners/${p.id}/mou`, uploadedAt: expect.any(String) })
  expect(fakeDrive.uploads.map((u) => [u.name, u.bytes.length])).toEqual([[name, PDF.length]])

  expect((await (await sendMou(cookie, p.id)).json()).mou.url).toBe(`/api/partners/${p.id}/mou`)
  expect(fakeDrive.trashed).toEqual(['drive-1'])
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.action, 'partner.mou_uploaded'))
  expect(logs.map((l) => l.before)).toEqual([null, { driveId: 'drive-1', name }])
  // Admin Sistem's audit list says the Drive file id is hidden
  const audit = await (await call(app, 'GET', `/api/audit-logs?entityId=${p.id}&action=partner.mou_uploaded`, { cookie: await cookieFor(app, 'admin_sistem') })).json()
  expect(audit.items.map((i: { after: unknown }) => i.after)).toEqual([{ driveId: DRIVE_ID_TEXT, name }, { driveId: DRIVE_ID_TEXT, name }])
  expect(JSON.stringify(audit)).not.toMatch(/drive-\d/)
})

test('the MoU downloads through the app for Staf Akademik and Pimpinan, never as a Drive link', async () => {
  const cookie = await cookieFor(app)
  const p = await add(cookie)
  const mou = (who: string) => call(app, 'GET', `/api/partners/${p.id}/mou`, { cookie: who })
  expect((await mou(cookie)).status).toBe(404)
  await sendMou(cookie, p.id)
  for (const who of [cookie, await cookieFor(app, 'pimpinan')]) {
    const res = await mou(who)
    expect([res.status, res.headers.get('content-type'), res.headers.get('content-disposition')]).toEqual([200, 'application/pdf', expect.stringContaining('MoU%20-%20Hotel%20Mulia%20Bali')])
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF)
  }
  expect((await mou(await cookieFor(app, 'dosen'))).status).toBe(403)
  const list = await (await call(app, 'GET', '/api/partners', { cookie })).json()
  expect(JSON.stringify(list)).not.toContain('drive')
})

test('a MoU whose save fails goes back out of Drive, and a replaced one left in Drive is logged as an error', async () => {
  const cookie = await cookieFor(app)
  const gone = await add(cookie)
  // The partner is deleted while its file is on the way to Drive
  fakeDrive.onUpload = async () => { await db.delete(partners).where(eq(partners.id, gone.id)) }
  expect((await sendMou(cookie, gone.id)).status).toBe(404)
  expect(fakeDrive.trashed).toEqual(['drive-1'])
  fakeDrive.onUpload = null

  const p = await add(cookie, { ...mulia, name: 'Hotel Lain' })
  expect((await sendMou(cookie, p.id)).status).toBe(200)
  const trash = vi.spyOn(fakeDriveClient, 'trash').mockRejectedValueOnce(new Error('Drive down'))
  const error = vi.spyOn(logger, 'error')
  expect((await sendMou(cookie, p.id)).status).toBe(200)
  expect(error).toHaveBeenCalledWith({ err: expect.any(Error), driveId: 'drive-2' }, 'replaced MoU not trashed')
  trash.mockRestore()
  error.mockRestore()
})

test('only a PDF for a known partner is uploaded, and Drive being down changes nothing', async () => {
  const cookie = await cookieFor(app)
  const p = await add(cookie)
  expect((await sendMou(cookie, p.id, new File([PNG], 'mou.pdf'))).status).toBe(415)
  expect((await sendMou(cookie, p.id, new File([PDF], 'mou.docx'))).status).toBe(415)
  expect((await sendMou(cookie, '0b7e5f7e-2f6a-4c2b-9a51-3c1f0f6a9d10')).status).toBe(404)
  fakeDrive.fail = 'unavailable'
  expect((await sendMou(cookie, p.id)).status).toBe(502)
  expect(fakeDrive.uploads).toEqual([])
  expect((await (await call(app, 'GET', '/api/partners', { cookie })).json()).items[0].mou).toBeNull()
})

test('Staf Akademik and dosen get the partner names for the Tempat magang picker, and nothing about the MoU', async () => {
  const cookie = await cookieFor(app)
  const hotel = await add(cookie, { ...mulia, endDate: '2099-12-31' })
  const resto = await add(cookie, { name: 'Bebek Tepi Sawah', type: 'restaurant', startDate: '2026-03-01', endDate: '2026-03-01' })
  for (const role of ['staf_akademik', 'dosen'] as const) {
    const page = await (await call(app, 'GET', '/api/partners/options?pageSize=100', { cookie: await cookieFor(app, role) })).json()
    expect(page).toEqual({ items: [{ id: resto.id, name: 'Bebek Tepi Sawah', type: 'restaurant', mouEndedOn: '2026-03-01' }, { id: hotel.id, name: 'Hotel Mulia Bali', type: 'hotel', mouEndedOn: null }], page: 1, pageSize: 100, total: 2 })
  }
  for (const role of ['pimpinan', 'mahasiswa'] as const) expect((await call(app, 'GET', '/api/partners/options', { cookie: await cookieFor(app, role) })).status).toBe(403)
})

test('partners are for Staf Akademik only; Pimpinan only reads the list', async () => {
  const p = await add(await cookieFor(app))
  for (const role of ['admin_sistem', 'pimpinan', 'dosen'] as const) {
    const cookie = await cookieFor(app, role)
    expect((await call(app, 'GET', '/api/partners', { cookie })).status).toBe(role === 'pimpinan' ? 200 : 403)
    expect((await call(app, 'POST', '/api/partners', { cookie, json: mulia })).status).toBe(403)
    expect((await sendMou(cookie, p.id)).status).toBe(403)
  }
})

test('a Mitra name differing only in case or spaces is refused, on create and on edit', async () => {
  const cookie = await cookieFor(app)
  const hotel = await add(cookie)
  const other = await add(cookie, { ...mulia, name: 'Hotel Sanur' })
  const dup = await call(app, 'POST', '/api/partners', { cookie, json: { ...mulia, name: 'hotel   MULIA bali' } })
  expect([dup.status, (await dup.json()).error]).toMatchObject([409, { code: 'PARTNER_NAME_TAKEN', message: 'Mitra Hotel Mulia Bali sudah ada.' }])
  const edit = await call(app, 'PATCH', `/api/partners/${other.id}`, { cookie, json: { name: 'HOTEL MULIA BALI' } })
  expect([edit.status, (await edit.json()).error.code]).toEqual([409, 'PARTNER_NAME_TAKEN'])
  // Changing only the case of its own name is fine
  expect((await call(app, 'PATCH', `/api/partners/${hotel.id}`, { cookie, json: { name: 'HOTEL MULIA BALI' } })).status).toBe(200)
})

test('options search finds the 150th Mitra', async () => {
  await db.insert(partners).values(Array.from({ length: 150 }, (_, i) => ({ name: `Mitra ${String(i + 1).padStart(3, '0')}`, type: 'hotel' as const, startDate: '2026-01-01', endDate: '2099-12-31' })))
  const cookie = await cookieFor(app, 'dosen')
  const found = await (await call(app, 'GET', '/api/partners/options?search=mitra%20150', { cookie })).json()
  expect(found).toMatchObject({ items: [{ name: 'Mitra 150', mouEndedOn: null }], total: 1 })
  expect((await (await call(app, 'GET', '/api/partners/options?search=%25', { cookie })).json()).total).toBe(0)
})

test('options mark a Mitra whose MoU has ended', async () => {
  const cookie = await cookieFor(app)
  await add(cookie, { name: 'Lama', type: 'hotel', startDate: '2020-01-01', endDate: '2021-01-31' })
  await add(cookie, { name: 'Baru', type: 'hotel', startDate: '2020-01-01', endDate: '2099-01-31' })
  const { items } = await (await call(app, 'GET', '/api/partners/options', { cookie })).json()
  expect(items.map((i: { name: string; mouEndedOn: string | null }) => [i.name, i.mouEndedOn])).toEqual([['Baru', null], ['Lama', '2021-01-31']])
})

test('the Mitra list counts running magang', async () => {
  const cookie = await cookieFor(app)
  const a = await makePartner('Hotel A')
  await makePartner('Hotel B')
  const dosen = await makeDosen({ name: 'Pak Andi' })
  const run = async (nim: string, partnerId: string, ended?: object) => {
    const { profileId } = await makeStudent({ nim, jurusan: 'FBS', level: 'd1', status: 'training' })
    await insertMagang(db, { profileId, supervisorId: dosen.id, partnerId, startedOn: null, ...ended })
  }
  await run('26FBS1001', a.id)
  await run('26FBS1002', a.id)
  await run('26FBS1003', a.id, { endedOn: '2026-10-01', endedAs: 'kembali' })
  const list = await (await call(app, 'GET', '/api/partners?search=hotel', { cookie })).json()
  expect(list.items.map((p: { name: string; activeMagang: number }) => [p.name, p.activeMagang])).toEqual([['Hotel A', 2], ['Hotel B', 0]])
  expect(list.total).toBe(2)
  expect((await (await call(app, 'GET', '/api/partners?search=hotel%20b', { cookie })).json()).items).toHaveLength(1)
  // A run of spaces in the search counts as one, as names do
  expect((await (await call(app, 'GET', '/api/partners?search=hotel%20%20%20b', { cookie })).json()).items).toHaveLength(1)
  expect((await (await call(app, 'GET', '/api/partners/options?search=%20hotel%20%20b%20', { cookie })).json()).items).toHaveLength(1)
})

const hotel = (name: string) => ({ name, type: 'hotel' as const, startDate: '2026-01-01', endDate: '2027-12-31' })

test('two saves of the same name at the same instant leave one Mitra and a 409', async () => {
  const cookie = await cookieFor(app)
  const res = await Promise.all(['Hotel Kuta', ' hotel  KUTA '].map((name) => call(app, 'POST', '/api/partners', { cookie, json: { ...mulia, name } })))
  expect(res.map((r) => r.status).sort()).toEqual([201, 409])
  // Either save can win, and the 409 names the Mitra that won
  const { name } = await res.find((r) => r.status === 201)!.json()
  expect((await res.find((r) => r.status === 409)!.json()).error).toMatchObject({ code: 'PARTNER_NAME_TAKEN', message: `Mitra ${name} sudah ada.` })
})

// The race handler on its own, fed the error the database really raises (the service's pre-check would stop these first)
test('an insert that loses the race to the index becomes 409 PARTNER_NAME_TAKEN naming the existing Mitra', async () => {
  await db.insert(partners).values(hotel('Hotel Kuta'))
  const err = await db.insert(partners).values(hotel(' HOTEL  kuta ')).catch((e: unknown) => e)
  expect(await mapNameRace(err, 'HOTEL kuta')).toMatchObject({ status: 409, code: 'PARTNER_NAME_TAKEN', message: 'Mitra Hotel Kuta sudah ada.' })
})

test('a rename that loses the race to the index becomes 409 PARTNER_NAME_TAKEN naming the existing Mitra', async () => {
  await db.insert(partners).values(hotel('Hotel Kuta'))
  const other = firstRow(await db.insert(partners).values(hotel('Hotel Sanur')).returning())
  const err = await db.update(partners).set({ name: 'hotel kuta' }).where(eq(partners.id, other.id)).catch((e: unknown) => e)
  expect(await mapNameRace(err, 'hotel kuta')).toMatchObject({ status: 409, code: 'PARTNER_NAME_TAKEN', message: 'Mitra Hotel Kuta sudah ada.' })
})

test('any other error passes through the race handler unchanged', async () => {
  const boom = new Error('boom')
  expect(await mapNameRace(boom, 'Hotel Kuta')).toBe(boom)
})

test('a Mitra keeps an Alamat and the name of its PIC, both optional; blank is none', async () => {
  const cookie = await cookieFor(app)
  const bare = await add(cookie)
  expect(bare).toMatchObject({ address: null, picName: null })
  const full = await add(cookie, { name: 'Bebek Tepi Sawah', type: 'restaurant', startDate: '2026-03-01', endDate: '2027-03-01', address: ' Jl. Raya Goa Gajah, Ubud, Gianyar ', picName: ' Ni Made Sari ' })
  expect(full).toMatchObject({ address: 'Jl. Raya Goa Gajah, Ubud, Gianyar', picName: 'Ni Made Sari' })
  const list = await (await call(app, 'GET', '/api/partners', { cookie })).json()
  expect(list.items.map((p: { address: string | null; picName: string | null }) => [p.address, p.picName])).toEqual([['Jl. Raya Goa Gajah, Ubud, Gianyar', 'Ni Made Sari'], [null, null]])

  const patch = (id: string, json: object) => call(app, 'PATCH', `/api/partners/${id}`, { cookie, json })
  expect(await (await patch(bare.id, { address: 'Jl. Nusa Dua', picName: 'Kadek Ayu' })).json()).toMatchObject({ address: 'Jl. Nusa Dua', picName: 'Kadek Ayu' })
  // Blank clears it; the same value again changes nothing and writes no audit row
  expect(await (await patch(full.id, { picName: '  ' })).json()).toMatchObject({ address: 'Jl. Raya Goa Gajah, Ubud, Gianyar', picName: null })
  await patch(full.id, { address: 'Jl. Raya Goa Gajah, Ubud, Gianyar' })
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.action, 'partner.updated')).orderBy(auditLogs.id)
  expect(logs.map((l) => [l.before, l.after])).toEqual([
    [{ address: null, picName: null }, { address: 'Jl. Nusa Dua', picName: 'Kadek Ayu' }],
    [{ picName: 'Ni Made Sari' }, { picName: null }],
  ])
  const [created] = await db.select().from(auditLogs).where(eq(auditLogs.entityId, full.id))
  expect(created?.after).toMatchObject({ address: 'Jl. Raya Goa Gajah, Ubud, Gianyar', picName: 'Ni Made Sari' })
})

test('an Alamat over 500 characters or a PIC name over 200 is refused', async () => {
  const cookie = await cookieFor(app)
  const post = (over: object) => call(app, 'POST', '/api/partners', { cookie, json: { ...mulia, ...over } })
  expect((await post({ address: 'a'.repeat(501) })).status).toBe(422)
  expect((await post({ picName: 'a'.repeat(201) })).status).toBe(422)
  expect((await post({ address: 'a'.repeat(500), picName: 'a'.repeat(200) })).status).toBe(201)
})

test("a dosen's Tempat magang picker gets no Alamat or PIC", async () => {
  const cookie = await cookieFor(app)
  await add(cookie, { ...mulia, address: 'Jl. Nusa Dua', picName: 'Kadek Ayu' })
  const options = await (await call(app, 'GET', '/api/partners/options', { cookie: await cookieFor(app, 'dosen') })).json()
  expect(Object.keys(options.items[0]).sort()).toEqual(['id', 'mouEndedOn', 'name', 'type'])
})
