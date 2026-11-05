import { crc32, deflateRawSync } from 'node:zlib'
import ExcelJS from 'exceljs'
import { expect, test } from 'vitest'
import { z } from 'zod'
import { Phone } from '../src/lib/fields.ts'
import { MAX_IMPORT_ROWS, importFailed, parseRows, readSheet, writeSheet, writeTemplate } from '../src/lib/spreadsheet.ts'
import { sheetFile } from './helpers.ts'

const COLS = [
  { key: 'code', header: 'Kode', example: 'MK01' },
  { key: 'name', header: 'Nama', example: 'Budi' },
  { key: 'phone', header: 'No HP', example: '081234567890', text: true },
] as const

test('reads xlsx columns by header, ignoring case, spacing, order and blank rows', async () => {
  const file = await sheetFile([['NAMA', ' kode ', 'No  HP'], ['Budi', 'MK01', 81234567890], [null, null, null], ['Sari ', 'MK02', null]])
  expect(await readSheet(file, COLS)).toEqual([
    { row: 2, values: { code: 'MK01', name: 'Budi', phone: '81234567890' } },
    { row: 4, values: { code: 'MK02', name: 'Sari', phone: '' } },
  ])
})

test('an email typed as a link reads as its text', async () => {
  const file = await sheetFile([['Kode', 'Nama', 'No HP'], ['MK01', { text: 'a@spi.test', hyperlink: 'mailto:a@spi.test' }, '']])
  expect((await readSheet(file, COLS))[0].values.name).toBe('a@spi.test')
})

test('reads a semicolon CSV with a BOM and keeps leading zeros', async () => {
  const file = new File(['﻿Kode;Nama;No HP\r\nMK01;Budi;081234567890\r\n'], 'data.csv')
  expect(await readSheet(file, COLS)).toEqual([{ row: 2, values: { code: 'MK01', name: 'Budi', phone: '081234567890' } }])
})

test('reads a comma CSV with quoted cells', async () => {
  const file = new File(['Kode,Nama,No HP\nMK01,"Budi, S.Pd",0812\n'], 'data.csv')
  expect((await readSheet(file, COLS))[0].values.name).toBe('Budi, S.Pd')
})

test.each([
  ['a missing column', () => sheetFile([['Kode', 'Nama'], ['MK01', 'Budi']]), 1, 'Kolom "No HP" tidak ada'],
  ['headers without data', () => sheetFile([['Kode', 'Nama', 'No HP']]), 0, 'File tidak berisi data'],
  ['more than 2000 rows', () => sheetFile([['Kode', 'Nama', 'No HP'], ...Array.from({ length: 2001 }, (_, i) => [`MK${i}`, 'x', ''])]), 0, 'Maksimal 2000 baris per impor'],
  ['a broken xlsx', async () => new File(['not a zip'], 'data.xlsx'), 0, 'File tidak dapat dibaca'],
  ['a CSV of 20,001 blank lines', async () => new File([`Kode,Nama,No HP${'\n'.repeat(20_001)}`], 'data.csv'), 0, 'Maksimal 2000 baris per impor'],
])('refuses %s', async (_, make, row, message) => {
  await expect(readSheet(await make(), COLS)).rejects.toMatchObject({ status: 422, code: 'IMPORT_INVALID', details: { errors: [{ row, message }] } })
})

test('an xlsx with one cell on its last row reads only the stored rows', async () => {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Data')
  ws.addRow(['Kode', 'Nama', 'No HP'])
  ws.getRow(1_048_576).getCell(1).value = 'MK01'
  const file = new File([await wb.xlsx.writeBuffer()], 'far.xlsx')
  const started = performance.now()
  expect(await readSheet(file, COLS)).toEqual([{ row: 1_048_576, values: { code: 'MK01', name: '', phone: '' } }])
  expect(performance.now() - started).toBeLessThan(500)
})

test('an xlsx with a row number past Excel\'s last row is refused', async () => {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Data')
  ws.addRow(['Kode', 'Nama', 'No HP'])
  ws.getRow(2_000_000).getCell(1).value = 'MK01'
  const file = new File([await wb.xlsx.writeBuffer()], 'past-end.xlsx')
  await expect(readSheet(file, COLS)).rejects.toMatchObject({ status: 422, details: { errors: [{ row: 0, message: 'File tidak dapat dibaca' }] } })
})

test('only .xlsx and .csv are accepted', async () => {
  await expect(readSheet(new File(['x'], 'data.txt'), COLS)).rejects.toMatchObject({ status: 415, code: 'FILE_TYPE_NOT_ALLOWED' })
})

test('parseRows reports every bad cell with its row and column in Indonesian', () => {
  const schema = z.object({ code: z.string().regex(/^MK/, 'Kode harus diawali MK'), name: z.string(), phone: Phone.optional() })
  const { valid, errors } = parseRows([
    { row: 2, values: { code: 'MK01', name: 'A', phone: '' } },
    { row: 3, values: { code: 'X1', name: '', phone: '12' } },
  ], COLS, schema)
  expect(valid).toEqual([{ row: 2, data: { code: 'MK01', name: 'A' } }])
  expect(errors).toEqual([
    { row: 3, column: 'Kode', message: 'Kode harus diawali MK' },
    { row: 3, column: 'Nama', message: 'Wajib diisi' },
    { row: 3, column: 'No HP', message: 'Nomor HP tidak valid' },
  ])
})

test('Phone cleans what spreadsheets do to Indonesian numbers', () => {
  expect(Phone.parse('0812-3456-7890')).toBe('081234567890')
  expect(Phone.parse('81234567890')).toBe('081234567890')
  expect(Phone.parse('+62 812 3456 7890')).toBe('+6281234567890')
  expect(Phone.safeParse('12345').success).toBe(false)
})

test('a written sheet reads back with text columns intact', async () => {
  const bytes = await writeSheet(COLS, [{ code: 'MK01', name: 'Budi', phone: '081234567890' }])
  expect(await readSheet(new File([bytes], 'x.xlsx'), COLS)).toEqual([{ row: 2, values: { code: 'MK01', name: 'Budi', phone: '081234567890' } }])
})

test('a template has dropdowns on Data and one instruction row per column on Petunjuk', async () => {
  const cols = [...COLS, { key: 'g', header: 'Gender', example: 'Perempuan', options: ['Laki-laki', 'Perempuan'] }, { key: 'n', header: 'Catatan', example: '', note: 'Boleh kosong' }] as const
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(await writeTemplate(cols) as never)
  expect(wb.worksheets.map((w) => w.name)).toEqual(['Data', 'Petunjuk', 'Contoh'])
  expect(wb.getWorksheet('Data')!.getCell('D2').dataValidation).toMatchObject({ type: 'list', formulae: ['"Laki-laki,Perempuan"'], allowBlank: true })
  expect(wb.getWorksheet('Data')!.getCell(`D${MAX_IMPORT_ROWS + 1}`).dataValidation).toMatchObject({ type: 'list' })
  const petunjuk = wb.getWorksheet('Petunjuk')!
  expect(petunjuk.getRow(6).values).toEqual([, 'Catatan', 'Boleh kosong'])
  expect(petunjuk.getRow(5).values).toEqual([, 'Gender', 'Pilihan: Laki-laki, Perempuan'])
})

test('a template has headers alone on "Data" and the example on "Contoh"', async () => {
  const bytes = await writeTemplate(COLS)
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(bytes as never)
  expect(wb.worksheets.map((w) => w.name)).toEqual(['Data', 'Petunjuk', 'Contoh'])
  expect(wb.getWorksheet('Contoh')!.getRow(2).getCell(3).text).toBe('081234567890')
  await expect(readSheet(new File([bytes], 't.xlsx'), COLS)).rejects.toMatchObject({ details: { errors: [{ row: 0, message: 'File tidak berisi data' }] } })
})

test('importFailed orders by row, then column order, no column first', () => {
  const err = importFailed([{ row: 3, column: 'No HP', message: 'b' }, { row: 3, column: 'Kode', message: 'a' }, { row: 2, message: 'c' }], COLS)
  expect((err.details as { errors: unknown[] }).errors).toEqual([
    { row: 2, message: 'c' },
    { row: 3, column: 'Kode', message: 'a' },
    { row: 3, column: 'No HP', message: 'b' },
  ])
})

// One deflated entry of 51 MB of "a": a few KB zipped, over the 50 MB inflate budget
function zipBombBytes(): Uint8Array<ArrayBuffer> {
  const raw = Buffer.alloc(51 * 1024 * 1024, 97)
  const data = deflateRawSync(raw)
  const name = Buffer.from('a.txt')
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8)
  local.writeUInt32LE(crc32(raw), 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(name.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10)
  central.writeUInt32LE(crc32(raw), 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(name.length, 28)
  const cdOffset = local.length + name.length + data.length
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + name.length, 12); end.writeUInt32LE(cdOffset, 16)
  return new Uint8Array(Buffer.concat([local, name, data, central, name, end]))
}

test('an xlsx that inflates past 50 MB is refused before it is loaded', async () => {
  await expect(readSheet(new File([zipBombBytes()], 'bomb.xlsx'), COLS)).rejects.toMatchObject({ status: 422, details: { errors: [{ row: 0, message: 'File terlalu besar untuk diimpor' }] } })
})

test.each([
  ['prepended junk bytes', () => new Uint8Array(Buffer.concat([Buffer.alloc(100, 1), zipBombBytes()]))],
  ['a zero entry count in the end record', () => {
    const b = Buffer.from(zipBombBytes())
    b.writeUInt16LE(0, b.length - 22 + 8)
    b.writeUInt16LE(0, b.length - 22 + 10)
    return new Uint8Array(b)
  }],
])('the unzip guard is not fooled by %s', async (_, make) => {
  await expect(readSheet(new File([make()], 'bomb.xlsx'), COLS)).rejects.toMatchObject({ status: 422, code: 'IMPORT_INVALID' })
})
