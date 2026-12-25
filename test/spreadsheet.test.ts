import { crc32, deflateRawSync } from 'node:zlib'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { expect, onTestFinished, test, vi } from 'vitest'
import { z } from 'zod'
import { Phone } from '../src/lib/fields.ts'
import { logger } from '../src/lib/logger.ts'
import { MAX_IMPORT_ROWS, buildSheet, importFailed, parseRows, readSheet, sheetSlots, writeSheet, writeTemplate } from '../src/lib/spreadsheet.ts'
import { sheetFile } from './helpers.ts'
import { defined } from '../src/lib/test-support.ts'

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
  expect(defined((await readSheet(file, COLS))[0]).values.name).toBe('a@spi.test')
})

test('reads a semicolon CSV with a BOM and keeps leading zeros', async () => {
  const file = new File(['﻿Kode;Nama;No HP\r\nMK01;Budi;081234567890\r\n'], 'data.csv')
  expect(await readSheet(file, COLS)).toEqual([{ row: 2, values: { code: 'MK01', name: 'Budi', phone: '081234567890' } }])
})

test('reads a comma CSV with quoted cells', async () => {
  const file = new File(['Kode,Nama,No HP\nMK01,"Budi, S.Pd",0812\n'], 'data.csv')
  expect(defined((await readSheet(file, COLS))[0]).values.name).toBe('Budi, S.Pd')
})

test.each([
  ['a missing column', () => sheetFile([['Kode', 'Nama'], ['MK01', 'Budi']]), 1, 'Kolom "No HP" tidak ada. Unduh template terbaru dari halaman impor ini (Unduh template), lalu salin datanya ke sana.'],
  ['headers without data', () => sheetFile([['Kode', 'Nama', 'No HP']]), 0, 'File tidak berisi data'],
  ['more than 2000 rows', () => sheetFile([['Kode', 'Nama', 'No HP'], ...Array.from({ length: 2001 }, (_, i) => [`MK${i}`, 'x', ''])]), 0, 'Maksimal 2000 baris per impor'],
  ['an xlsx of 10,001 stored rows, refused before exceljs reads it', () => sheetFile([['Kode', 'Nama', 'No HP'], ...Array.from({ length: 10_001 }, () => ['', '', ' '])]), 0, 'Maksimal 2000 baris per impor'],
  ['a broken xlsx', async () => new File(['not a zip'], 'data.xlsx'), 0, 'File tidak dapat dibaca'],
  ['a CSV of 20,001 blank lines', async () => new File([`Kode,Nama,No HP${'\n'.repeat(20_001)}`], 'data.csv'), 0, 'Maksimal 2000 baris per impor'],
])('refuses %s', async (_, make, row, message) => {
  await expect(readSheet(await make(), COLS)).rejects.toMatchObject({ status: 422, code: 'IMPORT_INVALID', details: { errors: [{ row, message }] } })
})

test('the stored-row cap counts every sheet, not one at a time (audit 2026-12-09)', async () => {
  const wb = new ExcelJS.Workbook()
  wb.addWorksheet('Data').addRows([['Kode', 'Nama', 'No HP'], ['MK01', 'Budi', '']])
  // Each sheet under the cap, together over it: exceljs would build all of them
  for (const name of ['A', 'B']) wb.addWorksheet(name).addRows(Array.from({ length: 6_000 }, () => ['', '', ' ']))
  const file = new File([await wb.xlsx.writeBuffer()], 'many.xlsx')
  // Its own words (SAK-108): Data holds one row, so the limit of the import itself would not explain it
  await expect(readSheet(file, COLS)).rejects.toMatchObject({ status: 422, details: { errors: [{ row: 0, message: 'File ini berisi terlalu banyak baris di semua sheet. Hapus sheet lain selain Data, lalu unggah ulang.' }] } })
})

test('a bare <row/> counts toward the stored-row cap', async () => {
  // exceljs builds <row/> as it does <row r="5">, before it finds the file unreadable: 19 KB of them took 500 MB
  const file = async (n: number) => {
    const zip = await JSZip.loadAsync(await (await sheetFile([['Kode', 'Nama', 'No HP'], ['MK01', 'Budi', '']])).arrayBuffer())
    const path = 'xl/worksheets/sheet1.xml'
    zip.file(path, (await zip.file(path)!.async('string')).replace('</sheetData>', `${'<row/>'.repeat(n)}</sheetData>`))
    return new File([await zip.generateAsync({ type: 'arraybuffer' })], 'data.xlsx')
  }
  await expect(readSheet(await file(10_001), COLS)).rejects.toMatchObject({ status: 422, details: { errors: [{ row: 0, message: 'Maksimal 2000 baris per impor' }] } })
})

test('where reading a file stopped goes to the log, as the answer only says it could not be read, and never what is in the file', async () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
  onTestFinished(() => warn.mockRestore())
  // fast-csv's messages quote the line they stopped on, one that looks like a stack line included
  const csv = ['Kode,Nama\nMK01,"Rahasia,0811', 'Kode,Nama\nMK01,"Budi"Rahasia', 'Kode,Nama\nMK01,"Budi\n    at Rahasia (x:1:1)']
  for (const file of [new File(['not a zip'], 'data.xlsx'), ...csv.map((text) => new File([text], 'data.csv'))]) {
    warn.mockClear()
    await expect(readSheet(file, COLS)).rejects.toMatchObject({ code: 'IMPORT_INVALID' })
    expect(warn).toHaveBeenCalledExactlyOnceWith({ file: file.name.slice(-4).replace('.', ''), stoppedAt: expect.arrayContaining([expect.stringMatching(/^at /)]) }, 'import file not readable')
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Rahasia|Budi|MK01/)
  }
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

test('every downloaded sheet is in Cambria, headers bold, empty template cells too', async () => {
  const sheet = new ExcelJS.Workbook()
  await sheet.xlsx.load(await writeSheet(COLS, [{ code: 'MK01', name: 'Budi', phone: '081234567890' }]) as never)
  const data = sheet.getWorksheet('Data')!
  expect(data.getCell('A1').font).toMatchObject({ name: 'Cambria', bold: true })
  expect(data.getCell('C2').font).toMatchObject({ name: 'Cambria' })
  expect(data.getCell('C2').numFmt).toBe('@')
  const template = new ExcelJS.Workbook()
  await template.xlsx.load(await writeTemplate(COLS) as never)
  for (const ws of template.worksheets) expect(ws.getCell('A1').font, ws.name).toMatchObject({ name: 'Cambria', bold: true })
  expect(template.getWorksheet('Petunjuk')!.getCell('B2').font).toMatchObject({ name: 'Cambria' })
  expect(template.getWorksheet('Contoh')!.getCell('A2').font).toMatchObject({ name: 'Cambria' })
  expect(template.getWorksheet('Data')!.getColumn(1).font).toMatchObject({ name: 'Cambria' })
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

test('importFailed orders by row, then column order, no column first and a column not in the list last', () => {
  const err = importFailed([{ row: 3, column: 'Lain', message: 'd' }, { row: 3, column: 'No HP', message: 'b' }, { row: 3, message: 'e' }, { row: 3, column: 'Kode', message: 'a' }, { row: 2, message: 'c' }], COLS)
  expect((err.details as { errors: unknown[] }).errors).toEqual([
    { row: 2, message: 'c' },
    { row: 3, message: 'e' },
    { row: 3, column: 'Kode', message: 'a' },
    { row: 3, column: 'No HP', message: 'b' },
    { row: 3, column: 'Lain', message: 'd' },
  ])
})

test('a dropdown list Excel would cut or split is refused when the template is built', async () => {
  const col = (options: string[]) => [{ key: 'x', header: 'X', example: '', options }]
  await expect(writeTemplate(col(['A, B', 'C']))).rejects.toThrow('X')
  await expect(writeTemplate(col(Array.from({ length: 30 }, (_, i) => `Pilihan nomor ${i}`)))).rejects.toThrow('X')
  await expect(writeTemplate(col(['A', 'B']))).resolves.toBeInstanceOf(Uint8Array)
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
  await expect(readSheet(new File([make()], 'bomb.xlsx'), COLS)).rejects.toMatchObject({ status: 422, code: 'IMPORT_INVALID', details: { errors: [{ row: 0, message: 'File terlalu besar untuk diimpor' }] } })
})

// Extra XML after the cells of the first sheet, the way Excel itself writes it
const withSheetXml = async (rows: ExcelJS.CellValue[][], extra: string) => {
  const zip = await JSZip.loadAsync(await (await sheetFile(rows)).arrayBuffer())
  const path = 'xl/worksheets/sheet1.xml'
  zip.file(path, (await zip.file(path)!.async('string')).replace('</sheetData>', `</sheetData>${extra}`))
  return new File([await zip.generateAsync({ type: 'arraybuffer' })], 'data.xlsx')
}
const book = async (sheets: Record<string, ExcelJS.CellValue[][]>) => {
  const wb = new ExcelJS.Workbook()
  for (const [name, rows] of Object.entries(sheets)) {
    const ws = wb.addWorksheet(name)
    rows.forEach((r) => ws.addRow(r))
  }
  return new File([await wb.xlsx.writeBuffer()], 'data.xlsx')
}
const HEAD = ['Kode', 'Nama', 'No HP']

test('a dropdown or merged cells on whole columns are read past, not built cell by cell', async () => {
  // "Apply to the whole column" is one short range in the file; expanded, it is a million cells per column
  const dropdowns = ['A', 'B', 'C'].map((c) => `<dataValidation type="list" allowBlank="1" sqref="${c}2:${c}1048576"><formula1>"a,b"</formula1></dataValidation>`).join('')
  const file = await withSheetXml([HEAD, ['MK01', 'Budi', '0812']], `<mergeCells count="1"><mergeCell ref="E2:F1048576"/></mergeCells><dataValidations count="3">${dropdowns}</dataValidations>`)
  const started = performance.now()
  expect(await readSheet(file, COLS)).toEqual([{ row: 2, values: { code: 'MK01', name: 'Budi', phone: '0812' } }])
  expect(performance.now() - started).toBeLessThan(500)
})

test('a date cell reads as its day and a formula as its result', async () => {
  const file = await sheetFile([HEAD, [new Date('2026-08-01T00:00:00Z'), { formula: 'UPPER("budi")', result: 'BUDI' }, { formula: 'TODAY()', result: new Date('2027-01-05T00:00:00Z') }]])
  expect(await readSheet(file, COLS)).toEqual([{ row: 2, values: { code: '2026-08-01', name: 'BUDI', phone: '2027-01-05' } }])
})

test('a failed formula, a long number in a text column and an over-long cell are refused by cell', async () => {
  const file = await sheetFile([
    HEAD,
    ['MK01', { formula: 'VLOOKUP(1,A:A,1,0)', result: { error: '#N/A' } }, 5171014501070001],
    ['MK02', 'x'.repeat(2001), ''],
  ])
  await expect(readSheet(file, COLS)).rejects.toMatchObject({ status: 422, details: { errors: [
    { row: 2, column: 'Nama', message: expect.stringContaining('rumus') },
    { row: 2, column: 'No HP', message: expect.stringContaining('Ubah format kolom menjadi Teks') },
    { row: 3, column: 'Nama', message: expect.stringContaining('terlalu panjang') },
  ] } })
})

test('with several tabs the one named Data is read; without it only one tab may hold rows', async () => {
  // The template itself: Data, with Petunjuk and Contoh beside it
  const template = await book({ Petunjuk: [['Cara mengisi']], Data: [HEAD, ['MK01', 'Budi', '']], Contoh: [HEAD, ['MK99', 'Contoh', '']] })
  expect((await readSheet(template, COLS)).map((r) => r.values.code)).toEqual(['MK01'])
  const blankFirst = await book({ Sheet1: [], 'Kelas A': [HEAD, ['MK02', 'Sari', '']] })
  expect((await readSheet(blankFirst, COLS)).map((r) => r.values.code)).toEqual(['MK02'])
  // A tab per kelas would import the first and report success for all
  const perKelas = await book({ 'Kelas A': [HEAD, ['MK01', 'Budi', '']], 'Kelas B': [HEAD, ['MK02', 'Sari', '']] })
  await expect(readSheet(perKelas, COLS)).rejects.toMatchObject({ status: 422, details: { errors: [{ row: 0, message: expect.stringContaining('lebih dari satu sheet') }] } })
})

test('a wanted header that appears twice is refused, since which column was meant cannot be known', async () => {
  const file = await sheetFile([[...HEAD, 'nama', 'Catatan', 'Catatan'], ['MK01', 'Budi', '', 'Sari', 'a', 'b']])
  await expect(readSheet(file, COLS)).rejects.toMatchObject({ status: 422, details: { errors: [{ row: 1, message: 'Kolom "Nama" ada dua kali' }] } })
})

test('a CSV past 2 million characters is refused before it is parsed', async () => {
  const file = new File([`Kode,Nama,No HP\n${','.repeat(2_000_001)}`], 'data.csv')
  await expect(readSheet(file, COLS)).rejects.toMatchObject({ status: 422, details: { errors: [{ row: 0, message: 'File terlalu besar untuk diimpor' }] } })
})

// A file made by hand to get past the cleaning above: exceljs loads any entry whose name contains
// "xl/worksheets/sheetN.xml", after dropping a leading slash
const WHOLE_COLUMN = '<dataValidations count="3">' + ['A', 'B', 'C'].map((c) => `<dataValidation type="list" allowBlank="1" sqref="${c}2:${c}1048576"><formula1>"a,b"</formula1></dataValidation>`).join('') + '</dataValidations>'
const crafted = async (change: (zip: JSZip, sheetXml: string) => unknown) => {
  const zip = await JSZip.loadAsync(await (await sheetFile([HEAD, ['MK01', 'Budi', '0812']])).arrayBuffer())
  await change(zip, await zip.file('xl/worksheets/sheet1.xml')!.async('string'))
  return new File([await zip.generateAsync({ type: 'arraybuffer' })], 'data.xlsx')
}
const within = async (ms: number, file: File) => {
  const started = performance.now()
  const outcome = await readSheet(file, COLS).then((rows) => rows.map((r) => r.values.code), (e: { details: { errors: { message: string }[] } }) => defined(e.details.errors[0]).message)
  expect(performance.now() - started).toBeLessThan(ms)
  return outcome
}

test.each([
  ['a leading slash', '/xl/worksheets/sheet1.xml', true],
  ['a folder in front', 'x/xl/worksheets/sheet1.xml', true],
  ['a second sheet entry under another name', 'xl/worksheets/sheet9.xml.bak', false],
])('a sheet entry named with %s is cleaned like any other', async (_, name, moved) => {
  const file = await crafted((zip, xml) => {
    zip.file(name, xml.replace('</sheetData>', `</sheetData>${WHOLE_COLUMN}`))
    if (moved) zip.remove('xl/worksheets/sheet1.xml')
  })
  // The entry is still in the file as named, so this is what exceljs gets to see
  expect(Object.keys((await JSZip.loadAsync(await file.arrayBuffer())).files)).toContain(name)
  await within(500, file)
})

test('a closing tag with a space and a column range of two billion are cut out too', async () => {
  const spaced = await crafted((zip, xml) => zip.file('xl/worksheets/sheet1.xml', xml.replace('</sheetData>', `</sheetData>${WHOLE_COLUMN.replace('</dataValidations>', '</dataValidations >')}`)))
  expect(await within(500, spaced)).toEqual(['MK01'])
  const columns = await crafted((zip, xml) => zip.file('xl/worksheets/sheet1.xml', xml.replace('<sheetData>', '<cols><col min="1" max="2000000000" width="9" customWidth="1"/></cols><sheetData>')))
  expect(await within(500, columns)).toEqual(['MK01'])
})

test('a range block that is never closed is refused, not loaded', async () => {
  const file = await crafted((zip, xml) => zip.file('xl/worksheets/sheet1.xml', xml.replace('</sheetData>', `</sheetData>${WHOLE_COLUMN.replace('</dataValidations>', '')}`)))
  expect(await within(500, file)).toBe('File tidak dapat dibaca')
})

test('many unclosed or many small range blocks are dealt with in linear time', async () => {
  // A lazy pattern with a backreference scans to the end of the sheet from every opener that never closes
  const unclosed = await crafted((zip, xml) => zip.file('xl/worksheets/sheet1.xml', xml.replace('</sheetData>', `</sheetData>${'<cols '.repeat(50_000)}`)))
  expect(await within(500, unclosed)).toBe('File tidak dapat dibaca')
  const closed = await crafted((zip, xml) => zip.file('xl/worksheets/sheet1.xml', xml.replace('</sheetData>', `</sheetData>${'<cols></cols>'.repeat(50_000)}`)))
  expect(await within(500, closed)).toEqual(['MK01'])
  const names = await crafted(async (zip) => {
    const xml = await zip.file('xl/workbook.xml')!.async('string')
    zip.file('xl/workbook.xml', xml.replace('</sheets>', `</sheets>${'<definedNames '.repeat(50_000)}`))
  })
  expect(await within(500, names)).toBe('File tidak dapat dibaca')
})

test.each([['xl/workbook.xml'], ['/xl/workbook.xml']])('a named range over whole columns in %s is read past, not built cell by cell', async (name) => {
  // A list name made with Ctrl+Shift+Down covers a million rows per column; exceljs builds an object for each cell
  const file = await crafted(async (zip) => {
    const xml = await zip.file('xl/workbook.xml')!.async('string')
    zip.remove('xl/workbook.xml')
    zip.file(name, xml.replace('</sheets>', '</sheets><definedNames><definedName name="Daftar">Sheet1!$A$2:$Z$1048576</definedName></definedNames>'))
  })
  expect(await within(500, file)).toEqual(['MK01'])
})

test('a formula whose result is a long number is checked like a typed one', async () => {
  // The lookup's source cell was a number, so Excel already dropped the 16th digit of the NIK
  const file = await sheetFile([HEAD, ['MK01', 'Budi', { formula: 'VLOOKUP(A2,Ref!A:C,3,0)', result: 5171014501070000 }], ['MK02', { formula: 'REPT("x",2001)', result: 'x'.repeat(2001) }, '']])
  await expect(readSheet(file, COLS)).rejects.toMatchObject({ status: 422, details: { errors: [
    { row: 2, column: 'No HP', message: expect.stringContaining('Ubah format kolom menjadi Teks') },
    { row: 3, column: 'Nama', message: expect.stringContaining('terlalu panjang') },
  ] } })
})

// Building a workbook holds the event loop (about 200 ms for one of every student), so a few at once stalled every
// other request (load test 2026-12-17): they take turns, one at a time
test('a download waits while another workbook is being built', async () => {
  let release = () => {}
  const held = sheetSlots(() => new Promise<void>((done) => (release = done)))
  let sheet = false
  let template = false
  const both = Promise.all([
    writeSheet([{ key: 'a', header: 'A', example: 'x' }], [{ a: 'x' }]).then(() => (sheet = true)),
    writeTemplate([{ key: 'a', header: 'A', example: 'x' }]).then(() => (template = true)),
  ])
  await new Promise((r) => setTimeout(r, 50))
  expect([sheet, template]).toEqual([false, false])
  release()
  await held
  await both
  expect([sheet, template]).toEqual([true, true])
})

// The pegawai import builds its sheet of temporary passwords inside its transaction, so it never waits in that line
// while the transaction holds its rows (security review 2026-12-17)
test('a sheet built inside a transaction does not wait for the downloads', async () => {
  let release = () => {}
  const held = sheetSlots(() => new Promise<void>((done) => (release = done)))
  const bytes = await buildSheet([{ key: 'a', header: 'A', example: 'x' }], [{ a: 'x' }])
  expect(bytes.byteLength).toBeGreaterThan(0)
  release()
  await held
})

