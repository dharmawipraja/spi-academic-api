import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { registerFilePolicy, saveUpload } from '../src/modules/files/service.ts'
import { call, createUser, loginAs } from './helpers.ts'

const app = createApp()

const PDF = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n')
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10])
registerFilePolicy('test_finance', (user) => user.roles.includes('pimpinan'))

test('a real PDF is stored and its owner can download it', async () => {
  const u = await createUser()
  const rec = await saveUpload({ file: new File([PDF], 'bukti.pdf'), ownerId: u.id, purpose: 'test_finance' })
  expect(rec).toMatchObject({ mimeType: 'application/pdf', sizeBytes: PDF.length, originalName: 'bukti.pdf' })
  const res = await call(app, 'GET', `/api/files/${rec.id}`, { cookie: await loginAs(app, u) })
  expect(res.status).toBe(200)
  expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF)
  expect(res.headers.get('content-type')).toBe('application/pdf')
  expect(res.headers.get('content-length')).toBe(String(PDF.length))
  expect(res.headers.get('content-disposition')).toBe("inline; filename*=UTF-8''bukti.pdf")
  expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  expect(res.headers.get('cache-control')).toBe('private, no-store')
})

test('files whose content does not match the extension are refused', async () => {
  const u = await createUser()
  const html = new TextEncoder().encode('<html><script>alert(1)</script>')
  for (const file of [new File([html], 'evil.pdf'), new File([JPG], 'foto.png'), new File([PDF], 'virus.exe')]) {
    await expect(saveUpload({ file, ownerId: u.id, purpose: 'x' })).rejects.toMatchObject({ status: 415, code: 'FILE_TYPE_NOT_ALLOWED' })
  }
})

test('files over 10 MB are refused', async () => {
  const u = await createUser()
  const big = new Uint8Array(10 * 1024 * 1024 + 1)
  big.set(PDF)
  await expect(saveUpload({ file: new File([big], 'besar.pdf'), ownerId: u.id, purpose: 'x' })).rejects.toMatchObject({ status: 413 })
})

test('other users get 404 unless the purpose policy allows them', async () => {
  const owner = await createUser()
  const rec = await saveUpload({ file: new File([PDF], 'bukti.pdf'), ownerId: owner.id, purpose: 'test_finance' })
  const stranger = await loginAs(app, await createUser({ roles: ['mahasiswa'] }))
  const pimpinan = await loginAs(app, await createUser({ roles: ['pimpinan'] }))
  expect((await call(app, 'GET', `/api/files/${rec.id}`, { cookie: stranger })).status).toBe(404)
  expect((await call(app, 'GET', `/api/files/${rec.id}`, { cookie: pimpinan })).status).toBe(200)
  expect((await call(app, 'GET', `/api/files/${rec.id}`)).status).toBe(401)
})

test('an uppercase extension is accepted', async () => {
  const u = await createUser()
  const rec = await saveUpload({ file: new File([PDF], 'BUKTI.PDF'), ownerId: u.id, purpose: 'x' })
  expect(rec.mimeType).toBe('application/pdf')
})

test('a non-uuid id gets 422', async () => {
  const cookie = await loginAs(app, await createUser())
  const res = await call(app, 'GET', '/api/files/not-a-uuid', { cookie })
  expect(res.status).toBe(422)
  expect(await res.text()).not.toContain('invalid input syntax')
})

test('a second policy for the same purpose is refused, not silently swapped in', () => {
  expect(() => registerFilePolicy('test_finance', () => true)).toThrow('test_finance')
})
