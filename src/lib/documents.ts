import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { AlignmentType, Document, Packer, PageOrientation, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } from 'docx'
import pdfmake from 'pdfmake'
import type { Content, TDocumentDefinitions } from 'pdfmake/interfaces.js'

// A dokumen kelulusan described once, then written as .docx (staff touch it up in Word) or .pdf (print as is).
// shortcut: plain layouts with no logo or kop, until SPI sends its templates; then restyle here or fill a Word template

export type Block =
  | { kind: 'text'; text: string; size?: number; bold?: boolean; align?: 'left' | 'center'; spaceAfter?: number }
  | { kind: 'table'; headers: string[]; rows: string[][]; widths: number[] }
export type Doc = { orientation: 'portrait' | 'landscape'; blocks: Block[] }

export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
export const PDF_MIME = 'application/pdf'

const BODY_PT = 11

export async function renderDocx(doc: Doc): Promise<Uint8Array> {
  const cell = (text: string, bold = false) => new TableCell({ children: [new Paragraph({ children: [new TextRun({ text, bold, size: BODY_PT * 2 })] })] })
  const children = doc.blocks.map((b) => {
    if (b.kind === 'text') {
      return new Paragraph({
        alignment: b.align === 'center' ? AlignmentType.CENTER : AlignmentType.LEFT,
        spacing: { after: (b.spaceAfter ?? 6) * 20 },
        children: [new TextRun({ text: b.text, bold: b.bold, size: (b.size ?? BODY_PT) * 2 })],
      })
    }
    const total = b.widths.reduce((a, w) => a + w, 0)
    return new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      columnWidths: b.widths.map((w) => Math.round((w / total) * 9000)),
      rows: [new TableRow({ tableHeader: true, children: b.headers.map((h) => cell(h, true)) }), ...b.rows.map((r) => new TableRow({ children: r.map((v) => cell(v)) }))],
    })
  })
  const orientation = doc.orientation === 'landscape' ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT
  const file = new Document({ sections: [{ properties: { page: { size: { orientation } } }, children }] })
  return new Uint8Array(await Packer.toBuffer(file))
}

// pdfmake's own Roboto (Latin Extended, so Balinese names print); it may read those font files and nothing else, and no URL
const require = createRequire(import.meta.url)
const roboto = require('pdfmake/fonts/Roboto.js') as { Roboto: Record<string, string> }
const fontDir = dirname(roboto.Roboto.normal)
pdfmake.setFonts(roboto)
pdfmake.setUrlAccessPolicy(() => false)
pdfmake.setLocalAccessPolicy((path) => dirname(path) === fontDir)

export async function renderPdf(doc: Doc): Promise<Uint8Array> {
  const content: Content[] = doc.blocks.map((b) => {
    if (b.kind === 'text') return { text: b.text, fontSize: b.size ?? BODY_PT, bold: b.bold, alignment: b.align ?? 'left', margin: [0, 0, 0, b.spaceAfter ?? 6] }
    return {
      table: { headerRows: 1, widths: b.widths.map((w) => `${(w / b.widths.reduce((a, x) => a + x, 0)) * 100}%`), body: [b.headers.map((h) => ({ text: h, bold: true })), ...b.rows] },
      fontSize: BODY_PT,
      margin: [0, 0, 0, 8],
    }
  })
  const definition: TDocumentDefinitions = { pageSize: 'A4', pageOrientation: doc.orientation, pageMargins: 56, content, defaultStyle: { font: 'Roboto' } }
  return new Uint8Array(await pdfmake.createPdf(definition).getBuffer())
}
