import { Readable } from 'node:stream'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import type { Context } from 'hono'
import type { z } from '@hono/zod-openapi'
import { AppError } from './errors.ts'
import { logger } from './logger.ts'
import { XLSX_MIME } from './openapi.ts'
import { createSlots } from './slots.ts'
import { serverBusy } from './overload.ts'

// optional: a file without the column still imports, every cell read as blank (a column added after files were made)
// formerHeader: what the column was called before, still read, so a file downloaded before the rename still imports
export type Column = { key: string; header: string; example: string; text?: boolean; options?: readonly string[]; note?: string; optional?: boolean; formerHeader?: string }
export type SheetRow = { row: number; values: Record<string, string> }
// Row 0 means the whole file, row 1 is the header row
export type ImportError = { row: number; column?: string; message: string }
// What a downloaded file is for (a kelas kuliah), kept in the workbook's own properties (Subject and Title), which Excel
// keeps on save and staff never see in the sheet. A file without one (a CSV, or made by hand) simply has none.
// data: free text the writer keeps in the file (the document's description), such as what a pre-filled template held
export type FileMark = { id: string; name: string; data?: string }

export const MAX_IMPORT_ROWS = 2000
// Rows read at all, blank ones included, so a near-empty file cannot make the loop build a million rows
const MAX_SHEET_ROWS = 10_000

const MAX_UNZIPPED_BYTES = 50 * 1024 * 1024
// A CSV of 2,000 rows is a few hundred KB; a 10 MB one of bare delimiters would become millions of empty cells
const MAX_CSV_CHARS = 2_000_000
// No imported column holds more; one huge cell repeated down a sheet would otherwise be copied row by row
const MAX_CELL_CHARS = 2000

// Sorted by row, then by column order (no column first); without `columns`, rows keep their input order
export function importFailed(errors: ImportError[], columns: readonly Column[] = []): AppError {
  // No column first, then the file's column order; a column not in the list goes last
  const at = (e: ImportError) => (e.column === undefined ? -1 : columns.findIndex((c) => c.header === e.column) + 1 || columns.length + 1)
  const sorted = [...errors].sort((a, b) => a.row - b.row || at(a) - at(b))
  return new AppError(422, 'IMPORT_INVALID', `Impor dibatalkan: ${sorted.length} kesalahan. Perbaiki file lalu unggah ulang.`, { errors: sorted })
}

const fileError = (message: string, row = 0) => importFailed([{ row, message }])
const tooManyRows = () => fileError(`Maksimal ${MAX_IMPORT_ROWS} baris per impor`)
// The stored-row cap counts every sheet: with more than one, the other sheets are what to cut (SAK-108)
const tooManyRowsInSheets = () => fileError('File ini berisi terlalu banyak baris di semua sheet. Hapus sheet lain selain Data, lalu unggah ulang.')
const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase()

// A small .xlsx is a zip that can inflate to gigabytes. Count the real inflated bytes with the same zip reader exceljs
// uses (JSZip), so the guard and the loader cannot read one file two ways. Declared sizes are not trusted.
// Then take the dropdown, merge and column ranges out of every sheet, and the named ranges out of the workbook: exceljs
// builds an object for each cell such a range covers, so "apply to the whole column" in a 12 KB file costs over 100 MB
// and freezes the process while it runs, and one name over A2:Z1048576 costs over 2 GB.
// The import reads cell values only, so nothing it needs is lost.
type JSZipStream = {
  on(ev: string, fn: (arg: never) => void): JSZipStream
  pause(): JSZipStream
  resume(): JSZipStream
}

async function safeWorkbook(buf: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buf)
  let total = 0
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue
    await new Promise<void>((resolve, reject) => {
      // internalStream is public in JSZip but missing from its typings
      const stream = (entry as unknown as { internalStream(t: 'uint8array'): JSZipStream }).internalStream('uint8array')
      stream
        .on('data', ((chunk: Uint8Array) => {
          total += chunk.length
          if (total > MAX_UNZIPPED_BYTES) {
            stream.pause()
            reject(new Error('unzipped-too-big'))
          }
        }) as (arg: never) => void)
        .on('error', reject)
        .on('end', resolve)
        .resume()
    })
  }
  let rows = 0
  const sheets = Object.keys(zip.files).filter((p) => WORKSHEET_ENTRY.test(p)).length
  for (const [path, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue
    const cut = WORKSHEET_ENTRY.test(path) ? { blocks: RANGE_BLOCKS, left: RANGE_LEFT } : WORKBOOK_ENTRY.test(path) ? { blocks: NAME_BLOCKS, left: NAME_LEFT } : null
    if (!cut) continue
    const { blocks, left } = cut
    const xml = cutBlocks(await entry.async('string'), blocks)
    // exceljs builds every cell of every stored row of every sheet before the row cap in readSheet runs, so a big export
    // would fill the memory first: count the stored rows here, on the text, across all sheets (audit 2026-12-08, 2026-12-09)
    if (WORKSHEET_ENTRY.test(path) && (rows += xml.match(/<row[\s/>]/g)?.length ?? 0) > MAX_SHEET_ROWS + 1) throw sheets > 1 ? tooManyRowsInSheets() : tooManyRows()
    // A block the pattern could not cut out whole (never closed, say) is not something Excel saved
    if (left.test(xml)) throw new Error('range-block-left')
    zip.file(path, xml)
  }
  return zip.generateAsync({ type: 'nodebuffer' })
}

// Cuts each block from its opener to the first close tag of its name, in one pass: a lazy pattern with a backreference
// would scan to the end of the sheet again from every opener that never closes
function cutBlocks(xml: string, opener: RegExp): string {
  const kept: string[] = []
  let from = 0
  opener.lastIndex = 0
  for (let m = opener.exec(xml); m; m = opener.exec(xml)) {
    let end = opener.lastIndex
    if (!m[2]) {
      const close = new RegExp(`</${m[1]}\\s*>`, 'g')
      close.lastIndex = end
      if (!close.exec(xml)) throw new Error('range-block-left')
      end = close.lastIndex
    }
    kept.push(xml.slice(from, m.index))
    from = opener.lastIndex = end
  }
  kept.push(xml.slice(from))
  return kept.join('')
}

// The test exceljs itself uses for a worksheet entry (lib/xlsx/xlsx.js, exceljs 4.4.0): anywhere in the name, so
// "/xl/worksheets/sheet1.xml" or "x/xl/worksheets/sheet1.xml" is a sheet to it. A stricter test here would leave such an
// entry uncleaned and exceljs would still load it. Check this again when exceljs is upgraded.
const WORKSHEET_ENTRY = /xl\/worksheets\/sheet\d+[.]xml/
// What exceljs turns into one object per cell or per column: dropdowns, merged cells, and column settings (a crafted
// <col max="2000000000"> makes two billion columns)
// Openers only: cutBlocks finds each one's close tag
const RANGE_BLOCKS = /<(dataValidations|mergeCells|cols)[\s>]/g
const RANGE_LEFT = /<(dataValidations|mergeCells|cols)[\s>]/
// Named ranges live in the workbook entry, which exceljs takes only as exactly "xl/workbook.xml" after dropping a leading
// slash; it builds an object for every cell a name covers (a list name made with Ctrl+Shift+Down is a million rows)
const WORKBOOK_ENTRY = /^\/?xl\/workbook[.]xml$/
// Group 2 is set when the element closes itself
const NAME_BLOCKS = /<(definedNames)(?:\s*(\/>)|[\s>])/g
const NAME_LEFT = /<definedNames[\s>/]/

const severalSheets = () => fileError('File punya lebih dari satu sheet yang berisi data. Sisakan satu sheet saja, atau beri nama "Data" pada sheet yang mau diimpor.')

async function loadSheet(file: File, checkMark?: (mark: FileMark) => void): Promise<ExcelJS.Worksheet | undefined> {
  const wb = new ExcelJS.Workbook()
  const name = file.name.toLowerCase()
  if (name.endsWith('.xlsx')) {
    const buf = await safeWorkbook(Buffer.from(await file.arrayBuffer()))
    await wb.xlsx.load(buf as unknown as ExcelJS.Buffer)
    if (checkMark && wb.subject) checkMark({ id: wb.subject, name: wb.title ?? '', data: wb.description || undefined })
    // The template's own sheet is "Data". Otherwise only one sheet may hold rows: a workbook with a tab per kelas would
    // import its first tab and report success for the rest
    const data = wb.worksheets.find((s) => norm(s.name) === 'data')
    if (data) return data
    const filled = wb.worksheets.filter((s) => s.actualRowCount > 0)
    if (filled.length > 1) throw severalSheets()
    return filled[0] ?? wb.worksheets[0]
  }
  const text = (await file.text()).replace(/^﻿/, '')
  if (text.length > MAX_CSV_CHARS) throw fileError('File terlalu besar untuk diimpor')
  // exceljs makes a row for every line, blank or not; count them with fast-csv's own row delimiters first
  const breaks = /\r\n|\n|\r/g
  let lines = 0
  while (breaks.exec(text) && ++lines <= MAX_SHEET_ROWS);
  if (lines > MAX_SHEET_ROWS) throw tooManyRows()
  const [firstLine = ''] = text.split(/\r?\n/, 1)
  const count = (ch: string) => firstLine.split(ch).length - 1
  // The default map would turn 0812... into a number and dates into Date objects
  return wb.csv.read(Readable.from([text]), { map: (v: string) => v, parserOptions: { delimiter: count(';') > count(',') ? ';' : ',' } })
}

/** `checkMark` sees the file's FileMark when it has one, before any row is read, and throws to refuse the file */
export async function readSheet(file: File, columns: readonly Column[], checkMark?: (mark: FileMark) => void): Promise<SheetRow[]> {
  const name = file.name.toLowerCase()
  if (!name.endsWith('.xlsx') && !name.endsWith('.csv')) throw new AppError(415, 'FILE_TYPE_NOT_ALLOWED', 'Gunakan file .xlsx atau .csv')

  let ws: ExcelJS.Worksheet | undefined
  try {
    ws = await loadSheet(file, checkMark)
  } catch (err) {
    if (err instanceof AppError) throw err
    if ((err as Error).message === 'unzipped-too-big') throw fileError('File terlalu besar untuk diimpor')
    // Where the parser stopped, never its message: fast-csv's quotes the line it stopped on, which is a student's data
    const { message, stack = '' } = err as Error
    const stoppedAt = stack.replace(message, '').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('at ')).slice(0, 5)
    logger.warn({ file: name.endsWith('.csv') ? 'csv' : 'xlsx', stoppedAt }, 'import file not readable')
    ws = undefined
  }
  // Excel stops at row 1,048,576; exceljs doesn't, and eachRow walks every index up to a crafted row number
  if (!ws || ws.rowCount > 1_048_576) throw fileError('File tidak dapat dibaca')

  const headerCells = new Map<string, number>()
  const twice = new Set<string>()
  ws.getRow(1).eachCell({ includeEmpty: false }, (cell, col) => {
    const key = norm(cell.text)
    if (headerCells.has(key)) twice.add(key)
    else headerCells.set(key, col)
  })
  const former = (c: Column) => (c.formerHeader === undefined ? undefined : headerCells.get(norm(c.formerHeader)))
  const colOf = (c: Column) => headerCells.get(norm(c.header)) ?? former(c)
  const missing = columns.filter((c) => !c.optional && colOf(c) === undefined)
  if (missing.length) throw importFailed(missing.map((c) => ({ row: 1, message: `Kolom "${c.header}" tidak ada. Unduh template terbaru dari halaman impor ini (Unduh template), lalu salin datanya ke sana.` })))
  // Two columns with one header, or the new and the former one: which one staff meant can't be known
  const repeated = columns.filter((c) => twice.has(norm(c.header)) || (c.formerHeader !== undefined && twice.has(norm(c.formerHeader))) || (headerCells.has(norm(c.header)) && former(c) !== undefined))
  if (repeated.length) throw importFailed(repeated.map((c) => ({ row: 1, message: `Kolom "${c.header}" ada dua kali` })))

  const rows: SheetRow[] = []
  const unreadable: ImportError[] = []
  let seen = 0
  // Only rows stored in the file; walking to rowCount would create every missing row in between
  ws.eachRow({ includeEmpty: false }, (row, r) => {
    if (r === 1) return
    if (++seen > MAX_SHEET_ROWS) throw tooManyRows()
    const values = Object.fromEntries(columns.map((c) => {
      const col = colOf(c)
      if (col === undefined) return [c.key, '']
      const read = cellText(row.getCell(col), c)
      if (typeof read === 'string') return [c.key, read]
      unreadable.push({ row: r, column: c.header, message: read.error })
      return [c.key, '']
    }))
    if (Object.values(values).every((v) => v === '')) return
    rows.push({ row: r, values })
    if (rows.length > MAX_IMPORT_ROWS) throw tooManyRows()
  })
  if (unreadable.length) throw importFailed(unreadable, columns)
  if (!rows.length) throw fileError('File tidak berisi data')
  return rows
}

// One cell as the text staff see on screen. Excel may hold a date, a number or a formula where they typed text.
function cellText(cell: ExcelJS.Cell, column: Column): string | { error: string } {
  let v: unknown = cell.value
  const formula = cell.type === ExcelJS.ValueType.Formula
  if (formula) {
    v = (cell.value as ExcelJS.CellFormulaValue).result
    // A failed formula (#N/A) arrives as an object and would be stored as "[object Object]"
    if (v !== null && typeof v === 'object' && !(v instanceof Date)) return { error: 'Sel berisi rumus yang hasilnya galat. Ketik nilainya langsung.' }
  }
  // 85% typed in Excel is stored as 0.85 with a percent format, and exceljs gives the bare 0.85: refused, not read as 0.85 (SAK-24)
  if (typeof v === 'number' && cell.numFmt?.includes('%')) return { error: 'Sel ini berformat persen, jadi Excel menyimpan 85% sebagai 0,85. Ketik angkanya tanpa tanda %.' }
  // A real date cell: exceljs gives it at UTC midnight
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString().slice(0, 10)
  // Excel keeps 15 digits of a number, so a 16-digit NIK typed into a number cell, or looked up from one, has already
  // lost its last digit
  if (typeof v === 'number' && column.text && String(v).length >= 16) return { error: 'Sel ini berisi angka, jadi Excel sudah membuang digit terakhirnya. Ubah format kolom menjadi Teks, lalu ketik ulang.' }
  const text = (formula ? (v === undefined || v === null ? '' : String(v)) : cell.text).trim()
  return text.length > MAX_CELL_CHARS ? { error: `Isi sel terlalu panjang (lebih dari ${MAX_CELL_CHARS} karakter)` } : text
}

export function parseRows<T>(
  rows: SheetRow[],
  columns: readonly Column[],
  schema: z.ZodType<T>,
): { valid: { row: number; data: T }[]; errors: ImportError[] } {
  const valid: { row: number; data: T }[] = []
  const errors: ImportError[] = []
  const order = (key: unknown) => columns.findIndex((c) => c.key === key)
  for (const { row, values } of rows) {
    const input = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v === '' ? undefined : v]))
    // Per-parse map: only used for issues that carry no message of their own
    const result = schema.safeParse(input, { error: (iss) => (iss.input === undefined ? 'Wajib diisi' : 'Isi tidak valid') })
    if (result.success) {
      valid.push({ row, data: result.data })
      continue
    }
    const issues = result.error.issues.map((i) => ({ i, at: order(i.path[0]) })).sort((a, b) => a.at - b.at)
    for (const { i, at } of issues) {
      const column = columns[at]?.header
      errors.push({ row, ...(column !== undefined ? { column } : {}), message: i.message })
    }
  }
  return { valid, errors }
}

// Every downloaded sheet is in Cambria (the owner, 2026-12-06). Set on the column too, so what staff type into an empty
// template cell is Cambria as well
const FONT = { name: 'Cambria' }
const HEADER_FONT = { ...FONT, bold: true }

async function toBytes(wb: ExcelJS.Workbook): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await wb.xlsx.writeBuffer())
}

// Building a workbook holds the event loop, about 200 ms for one of every student. Four staff downloading at once took
// everyone else's p95 from 89 ms to 761 ms (load test 2026-12-17), so the downloads take turns, one at a time
// One still waiting after this long gives up with 503, so a line of downloads can't keep the rest waiting without end
export const SHEET_WAIT_MS = 30_000
export const sheetSlots = createSlots(1, { maxWaitMs: SHEET_WAIT_MS, busy: serverBusy })

function fillSheet(wb: ExcelJS.Workbook, name: string, columns: readonly Column[], rows: Record<string, string | number>[]) {
  const ws = wb.addWorksheet(name)
  ws.columns = columns.map((c) => ({ header: c.header, key: c.key, width: Math.max(14, c.header.length + 4), style: { font: FONT, ...(c.text ? { numFmt: '@' } : {}) } }))
  ws.getRow(1).font = HEADER_FONT
  for (const r of rows) ws.addRow(r)
  return ws
}

export function writeSheet(columns: readonly Column[], rows: Record<string, string | number>[], mark?: FileMark): Promise<Uint8Array<ArrayBuffer>> {
  return sheetSlots(() => buildSheet(columns, rows, mark))
}

/**
 * writeSheet without waiting its turn, for a small sheet built inside a transaction (the pegawai import's temporary
 * passwords): waiting behind downloads there would hold the transaction's rows and connection (security review 2026-12-17)
 */
export function buildSheet(columns: readonly Column[], rows: Record<string, string | number>[], mark?: FileMark): Promise<Uint8Array<ArrayBuffer>> {
  const wb = new ExcelJS.Workbook()
  if (mark) Object.assign(wb, { subject: mark.id, title: mark.name, ...(mark.data !== undefined && { description: mark.data }) })
  fillSheet(wb, 'Data', columns, rows)
  return toBytes(wb)
}

// Headers alone on "Data", so the example row can never be imported by mistake
export function writeTemplate(columns: readonly Column[]): Promise<Uint8Array<ArrayBuffer>> {
  return sheetSlots(() => buildTemplate(columns))
}

function buildTemplate(columns: readonly Column[]): Promise<Uint8Array<ArrayBuffer>> {
  const wb = new ExcelJS.Workbook()
  const data = fillSheet(wb, 'Data', columns, [])
  columns.forEach((c, i) => {
    if (!c.options) return
    // Excel cuts a list formula at 255 characters and splits it on commas, so such a list would not offer what it says
    const list = c.options.join(',')
    if (list.length > 253 || c.options.some((o) => /[,"]/.test(o))) throw new Error(`Template column ${c.header}: its options do not fit a dropdown`)
    // shortcut: a per-cell list validation (exceljs has no range form), fine at 2,000 rows
    for (let r = 2; r <= MAX_IMPORT_ROWS + 1; r++) {
      data.getCell(r, i + 1).dataValidation = { type: 'list', allowBlank: true, formulae: [`"${list}"`], showErrorMessage: true, errorStyle: 'stop', error: 'Pilih dari daftar' }
    }
  })
  const guide = wb.addWorksheet('Petunjuk')
  guide.columns = [{ header: 'Kolom', key: 'k', width: 24, style: { font: FONT } }, { header: 'Isian', key: 'v', width: 70, style: { font: FONT } }]
  guide.getRow(1).font = HEADER_FONT
  for (const c of columns) guide.addRow({ k: c.header, v: c.note ?? (c.options ? `Pilihan: ${c.options.join(', ')}` : '') })
  fillSheet(wb, 'Contoh', columns, [Object.fromEntries(columns.map((c) => [c.key, c.example]))])
  return toBytes(wb)
}

export function xlsxResponse(c: Context, bytes: Uint8Array, filename: string): Response {
  return c.body(bytes as Uint8Array<ArrayBuffer>, 200, {
    'Content-Type': XLSX_MIME,
    'Content-Disposition': `attachment; filename="${filename}"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  })
}
