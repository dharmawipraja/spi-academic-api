import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { call, cookieFor } from './helpers.ts'
import { fakeDrive } from './fake-drive.ts'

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
  expect((await res.json()).mou).toEqual({ name, url: 'https://drive.google.com/file/d/drive-1/view', uploadedAt: expect.any(String) })
  expect(fakeDrive.uploads.map((u) => [u.name, u.bytes.length])).toEqual([[name, PDF.length]])

  expect((await (await sendMou(cookie, p.id)).json()).mou.url).toBe('https://drive.google.com/file/d/drive-2/view')
  expect(fakeDrive.trashed).toEqual(['drive-1'])
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.action, 'partner.mou_uploaded'))
  expect(logs.map((l) => l.before)).toEqual([null, { driveId: 'drive-1', name }])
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

test('Staf Akademik and dosen get the partner names for the Tempat OJT picker, and nothing about the MoU', async () => {
  const cookie = await cookieFor(app)
  const hotel = await add(cookie)
  const resto = await add(cookie, { name: 'Bebek Tepi Sawah', type: 'restaurant', startDate: '2026-03-01', endDate: '2026-03-01' })
  for (const role of ['staf_akademik', 'dosen'] as const) {
    const page = await (await call(app, 'GET', '/api/partners/options?pageSize=100', { cookie: await cookieFor(app, role) })).json()
    expect(page).toEqual({ items: [{ id: resto.id, name: 'Bebek Tepi Sawah', type: 'restaurant' }, { id: hotel.id, name: 'Hotel Mulia Bali', type: 'hotel' }], page: 1, pageSize: 100, total: 2 })
  }
  for (const role of ['staf_keuangan', 'mahasiswa'] as const) expect((await call(app, 'GET', '/api/partners/options', { cookie: await cookieFor(app, role) })).status).toBe(403)
})

test('partners are for Staf Akademik only', async () => {
  const p = await add(await cookieFor(app))
  for (const role of ['staf_keuangan', 'pimpinan', 'dosen'] as const) {
    const cookie = await cookieFor(app, role)
    expect((await call(app, 'GET', '/api/partners', { cookie })).status).toBe(403)
    expect((await call(app, 'POST', '/api/partners', { cookie, json: mulia })).status).toBe(403)
    expect((await sendMou(cookie, p.id)).status).toBe(403)
  }
})
