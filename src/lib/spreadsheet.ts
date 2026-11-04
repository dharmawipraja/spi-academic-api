import { Readable } from 'node:stream'
import ExcelJS from 'exceljs'
import type { Context } from 'hono'
import type { z } from '@hono/zod-openapi'
import { AppError } from './errors.ts'
import { XLSX_MIME } from './openapi.ts'

export type Column = { key: string; header: string; example: string; text?: boolean }
export type SheetRow = { row: number; values: Record<string, string> }
// Row 0 means the whole file, row 1 is the header row
export type ImportError = { row: number; column?: string; message: string }

export const MAX_IMPORT_ROWS = 2000

export function importFailed(errors: ImportError[]): AppError {
  const sorted = [...errors].sort((a, b) => a.row - b.row) // stable: callers list columns in order
  return new AppError(422, 'IMPORT_INVALID', `Impor dibatalkan: ${sorted.length} kesalahan. Perbaiki file lalu unggah ulang.`, { errors: sorted })
}

const fileError = (message: string, row = 0) => importFailed([{ row, message }])
const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase()

async function loadSheet(file: File): Promise<ExcelJS.Worksheet | undefined> {
  const wb = new ExcelJS.Workbook()
  const name = file.name.toLowerCase()
  if (name.endsWith('.xlsx')) {
    await wb.xlsx.load(Buffer.from(await file.arrayBuffer()) as unknown as ExcelJS.Buffer)
    return wb.worksheets[0]
  }
  const text = (await file.text()).replace(/^﻿/, '')
  const firstLine = text.split(/\r?\n/, 1)[0]
  const count = (ch: string) => firstLine.split(ch).length - 1
  // The default map would turn 0812... into a number and dates into Date objects
  return wb.csv.read(Readable.from([text]), { map: (v: string) => v, parserOptions: { delimiter: count(';') > count(',') ? ';' : ',' } })
}

export async function readSheet(file: File, columns: readonly Column[]): Promise<SheetRow[]> {
  const name = file.name.toLowerCase()
  if (!name.endsWith('.xlsx') && !name.endsWith('.csv')) throw new AppError(415, 'FILE_TYPE_NOT_ALLOWED', 'Gunakan file .xlsx atau .csv')

  let ws: ExcelJS.Worksheet | undefined
  try {
    ws = await loadSheet(file)
  } catch {
    ws = undefined
  }
  if (!ws) throw fileError('File tidak dapat dibaca')

  const headerCells = new Map<string, number>()
  ws.getRow(1).eachCell({ includeEmpty: false }, (cell, col) => {
    const key = norm(cell.text)
    if (!headerCells.has(key)) headerCells.set(key, col)
  })
  const missing = columns.filter((c) => !headerCells.has(norm(c.header)))
  if (missing.length) throw importFailed(missing.map((c) => ({ row: 1, message: `Kolom "${c.header}" tidak ada` })))

  const rows: SheetRow[] = []
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r)
    const values = Object.fromEntries(columns.map((c) => [c.key, row.getCell(headerCells.get(norm(c.header))!).text.trim()]))
    if (Object.values(values).every((v) => v === '')) continue
    rows.push({ row: r, values })
  }
  if (!rows.length) throw fileError('File tidak berisi data')
  if (rows.length > MAX_IMPORT_ROWS) throw fileError(`Maksimal ${MAX_IMPORT_ROWS} baris per impor`)
  return rows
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
    for (const { i, at } of issues) errors.push({ row, ...(at >= 0 ? { column: columns[at].header } : {}), message: i.message })
  }
  return { valid, errors }
}

async function toBytes(wb: ExcelJS.Workbook): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await wb.xlsx.writeBuffer())
}

function fillSheet(wb: ExcelJS.Workbook, name: string, columns: readonly Column[], rows: Record<string, string>[]) {
  const ws = wb.addWorksheet(name)
  ws.columns = columns.map((c) => ({ header: c.header, key: c.key, width: Math.max(14, c.header.length + 4), ...(c.text ? { style: { numFmt: '@' } } : {}) }))
  ws.getRow(1).font = { bold: true }
  for (const r of rows) ws.addRow(r)
}

export async function writeSheet(columns: readonly Column[], rows: Record<string, string>[]): Promise<Uint8Array<ArrayBuffer>> {
  const wb = new ExcelJS.Workbook()
  fillSheet(wb, 'Data', columns, rows)
  return toBytes(wb)
}

// Headers alone on "Data", so the example row can never be imported by mistake
export async function writeTemplate(columns: readonly Column[]): Promise<Uint8Array<ArrayBuffer>> {
  const wb = new ExcelJS.Workbook()
  fillSheet(wb, 'Data', columns, [])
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
