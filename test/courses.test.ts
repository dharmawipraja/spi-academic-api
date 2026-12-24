import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { XLSX_MIME } from '../src/lib/openapi.ts'
import { courses } from '../src/modules/courses/schema.ts'
import { call, cookieFor, readXlsx, sheetFile, upload } from './helpers.ts'

const app = createApp()

const HEAD = ['Kode', 'Nama', 'Nama (Bahasa Indonesia)', 'SKS', 'Bobot Kehadiran', 'Bobot Tugas', 'Bobot Sikap', 'Bobot UAS', 'Bobot Praktik']
// A template downloaded before Bobot Sikap (2026-11-27), the Bahasa Indonesia name and Ujian's rename to UAS (2026-12-24):
// it still imports, with Sikap 0
const OLD_HEAD = ['Kode', 'Nama', 'SKS', 'Bobot Kehadiran', 'Bobot Tugas', 'Bobot Praktik', 'Bobot Ujian']

test('a new course gets the default weights, and weights must sum to 100 in the database too', async () => {
  const cookie = await cookieFor(app)
  const c = await (await call(app, 'POST', '/api/courses', { cookie, json: { code: ' mk01 ', name: 'Food Production 1', nameIndonesian: ' Produksi Makanan 1 ', sks: 3 } })).json()
  // SPI's default split (2026-11-27)
  expect(c).toMatchObject({ code: 'MK01', nameIndonesian: 'Produksi Makanan 1', weights: { kehadiran: 20, tugas: 10, sikap: 10, praktik: 35, ujian: 25 } })
  expect((await call(app, 'POST', '/api/courses', { cookie, json: { code: 'MK02', name: 'X', nameIndonesian: 'Y', sks: 2, weights: { kehadiran: 10, tugas: 20, sikap: 10, praktik: 40, ujian: 30 } } })).status).toBe(422)
  const own = await call(app, 'POST', '/api/courses', { cookie, json: { code: 'MK03', name: 'X', nameIndonesian: 'Y', sks: 2, weights: { kehadiran: 10, tugas: 20, sikap: 5, praktik: 40, ujian: 25 } } })
  expect((await own.json()).weights).toEqual({ kehadiran: 10, tugas: 20, sikap: 5, praktik: 40, ujian: 25 })
  const edited = await call(app, 'PATCH', `/api/courses/${c.id}`, { cookie, json: { weights: { kehadiran: 20, tugas: 10, sikap: 0, praktik: 45, ujian: 25 } } })
  expect((await edited.json()).weights.sikap).toBe(0)
  expect((await (await call(app, 'POST', '/api/courses', { cookie, json: { code: 'mk01', name: 'X', nameIndonesian: 'Y', sks: 2 } })).json()).error.code).toBe('COURSE_CODE_TAKEN')
  // Both names are required on a new course
  expect((await call(app, 'POST', '/api/courses', { cookie, json: { code: 'MK04', name: 'X', sks: 2 } })).status).toBe(422)
  await expect(db.update(courses).set({ weightUjian: 50 })).rejects.toMatchObject({ cause: { constraint_name: 'courses_weights_sum_100' } })
  await expect(db.update(courses).set({ weightSikap: 30 })).rejects.toMatchObject({ cause: { constraint_name: 'courses_weights_sum_100' } })
})

test('a course import writes every row or none, and the same file twice changes nothing', async () => {  // spec §9, Review Focus 2
  const cookie = await cookieFor(app)
  const bad = await sheetFile([HEAD,
    ['MK01', 'Food Production 1', 'Produksi Makanan 1', 3, null, null, null, null, null],
    ['MK02', 'Bar 1', null, 'dua', null, null, null, null, null],
    ['mk01', 'Duplikat', null, 2, null, null, null, null, null],
    ['MK03', 'Barista', null, 2, 10, 20, 10, null, 40],
    ['MK04', 'Teori', null, 2, 50, 40, 10, 10, 0],
  ])
  const res = await upload(app, '/api/courses/import', { cookie, file: bad })
  expect(res.status).toBe(422)
  expect((await res.json()).error.details.errors).toEqual([
    { row: 3, column: 'SKS', message: 'SKS harus angka 1 sampai 20' },
    { row: 4, column: 'Kode', message: 'Kode MK01 muncul lebih dari sekali' },
    { row: 5, column: 'Bobot UAS', message: 'Isi semua bobot atau kosongkan semuanya (Bobot Sikap boleh kosong, artinya 0)' },
    { row: 6, column: 'Bobot UAS', message: 'Jumlah bobot harus 100' },
  ])
  expect(await db.select().from(courses)).toEqual([])

  // Blank weights take the default; a blank Sikap with the others filled is 0
  const good = await sheetFile([HEAD, ['MK01', 'Food Production 1', 'Produksi Makanan 1', 3, null, null, null, null, null], ['MK02', 'Teori', null, 2, 50, 10, 10, 30, 0], ['MK05', 'Bar 2', null, 2, 50, 20, null, 30, 0]])
  expect(await (await upload(app, '/api/courses/import', { cookie, file: good })).json()).toEqual({ imported: 3 })
  const sikap = Object.fromEntries((await db.select().from(courses)).map((c) => [c.code, c.weightSikap]))
  expect(sikap).toEqual({ MK01: 10, MK02: 10, MK05: 0 })
  // An empty Bahasa Indonesia name is none, filled in later through Ubah
  expect(Object.fromEntries((await db.select().from(courses)).map((c) => [c.code, c.nameIndonesian]))).toEqual({ MK01: 'Produksi Makanan 1', MK02: null, MK05: null })
  const again = await (await upload(app, '/api/courses/import', { cookie, file: good })).json()
  expect(again.error.details.errors.map((e: { message: string }) => e.message)).toEqual(['Kode mata kuliah sudah digunakan', 'Kode mata kuliah sudah digunakan', 'Kode mata kuliah sudah digunakan'])
  expect(await db.select().from(courses)).toHaveLength(3)
  // A code both repeated in the file and already in the system gets one error per row, not two in one cell
  const twice = await sheetFile([HEAD, ['MK01', 'Lagi', null, 2, null, null, null, null, null], ['mk01', 'Lagi', null, 2, null, null, null, null, null]])
  expect((await (await upload(app, '/api/courses/import', { cookie, file: twice })).json()).error.details.errors).toEqual([
    { row: 2, column: 'Kode', message: 'Kode mata kuliah sudah digunakan' },
    { row: 3, column: 'Kode', message: 'Kode MK01 muncul lebih dari sekali' },
  ])

  // An old template, with no Bobot Sikap column, still imports
  const old = await sheetFile([OLD_HEAD, ['MK06', 'Bar 3', 2, 10, 20, 40, 30]])
  expect(await (await upload(app, '/api/courses/import', { cookie, file: old })).json()).toEqual({ imported: 1 })
  expect((await db.select().from(courses)).find((c) => c.code === 'MK06')).toMatchObject({ weightSikap: 0, weightPraktik: 40, weightUjian: 30 })
})

test('the template downloads as an empty xlsx with the import columns', async () => {
  const res = await call(app, 'GET', '/api/courses/import-template', { cookie: await cookieFor(app) })
  expect(res.headers.get('content-type')).toBe(XLSX_MIME)
  expect(res.headers.get('content-disposition')).toContain('template-mata-kuliah.xlsx')
  expect((await readXlsx(res))[0]).toEqual(HEAD)
})

test('an import over 10 MB is refused before it is parsed, and only Staf Akademik may import', async () => {
  const big = new File([new Uint8Array(11 * 1024 * 1024)], 'big.xlsx')
  expect((await (await upload(app, '/api/courses/import', { cookie: await cookieFor(app), file: big })).json()).error.code).toBe('FILE_TOO_LARGE')
  expect((await upload(app, '/api/courses/import', { cookie: await cookieFor(app, 'pimpinan'), file: await sheetFile([HEAD]) })).status).toBe(403)
})

test('a course search longer than 200 characters is refused', async () => {
  const res = await call(app, 'GET', `/api/courses?search=${'a'.repeat(201)}`, { cookie: await cookieFor(app) })
  expect(res.status).toBe(422)
})

test('courses list, search by code or either name, page, edit and delete', async () => {
  const cookie = await cookieFor(app)
  const add = async (code: string, name: string, nameIndonesian: string, sks: number) => (await (await call(app, 'POST', '/api/courses', { cookie, json: { code, name, nameIndonesian, sks } })).json()).id as string
  const a = await add('MK01', 'Food Production', 'Produksi Makanan', 3)
  await add('MK02', 'Pastry', 'Kue', 2)
  await add('BV01', 'Beverage', 'Minuman', 2)
  const list = async (q: string) => (await (await call(app, 'GET', `/api/courses?${q}`, { cookie })).json()) as { items: { code: string }[]; total: number }
  const codes = async (q: string) => (await list(q)).items.map((c) => c.code)
  expect(await codes('search=mk0')).toEqual(['MK01', 'MK02'])
  expect(await codes('search=pastry')).toEqual(['MK02'])
  expect(await codes('search=minum')).toEqual(['BV01'])
  expect(await codes('search=%25')).toEqual([])
  expect(await list('pageSize=1&page=2&sort=code')).toMatchObject({ items: [{ code: 'MK01' }], total: 3 })
  expect(await codes('sort=sks&dir=desc')).toEqual(['MK01', 'BV01', 'MK02'])

  const patch = (id: string, json: object) => call(app, 'PATCH', `/api/courses/${id}`, { cookie, json })
  expect(await (await patch(a, { name: 'Food Production 1', sks: 4 })).json()).toMatchObject({ code: 'MK01', name: 'Food Production 1', sks: 4 })
  for (const bad of [{ sks: 0 }, { sks: 21 }, { sks: 2.5 }, { code: ' ' }, { code: 'X'.repeat(21) }]) expect((await patch(a, bad)).status, JSON.stringify(bad)).toBe(422)
  expect((await (await patch(a, { code: 'mk02' })).json()).error.code).toBe('COURSE_CODE_TAKEN')
  expect((await call(app, 'DELETE', `/api/courses/${a}`, { cookie })).status).toBe(204)
  expect((await call(app, 'DELETE', `/api/courses/${a}`, { cookie })).status).toBe(404)
  expect((await patch(a, { name: 'X' })).status).toBe(404)
})
