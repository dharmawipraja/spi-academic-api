import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { AlignmentType, Document, Footer, Packer, PageOrientation, Paragraph, Table, TableBorders, TableCell, TableRow, TextRun, WidthType } from 'docx'
import pdfmake from 'pdfmake'
import type { Content, TDocumentDefinitions } from 'pdfmake/interfaces.js'

// A dokumen kelulusan described once, then written as .docx (staff touch it up in Word) or .pdf (print as is).
// shortcut: no logo, rule line or spanning headers (the transkrip follows SPI's template in text only); add them here when SPI asks

export type Block =
  | { kind: 'text'; text: string; size?: number; bold?: boolean; align?: 'left' | 'center'; spaceAfter?: number }
  // A cell's "\n" starts a new line in it
  | { kind: 'table'; headers: string[]; rows: string[][]; widths: number[] }
  // Label : value lines with no borders
  | { kind: 'fields'; rows: [string, string][] }
  // Two columns of lines side by side; '' is a blank line (the space to sign in)
  | { kind: 'signatures'; left: string[]; right: string[] }
  // The page footer's lines, centred on every page
  | { kind: 'footer'; lines: string[] }
export type Doc = { orientation: 'portrait' | 'landscape'; blocks: Block[] }

export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
export const PDF_MIME = 'application/pdf'

const BODY_PT = 11
const FOOTER_PT = 8

export async function renderDocx(doc: Doc): Promise<Uint8Array> {
  const lines = (text: string, o: { bold?: boolean; size?: number; center?: boolean } = {}) => text.split('\n').map((line) =>
    new Paragraph({ alignment: o.center ? AlignmentType.CENTER : AlignmentType.LEFT, children: [new TextRun({ text: line, bold: o.bold, size: (o.size ?? BODY_PT) * 2 })] }))
  const cell = (text: string, bold = false) => new TableCell({ children: lines(text, { bold }) })
  const plain = (rows: string[][], widths: number[]) => new Table({
    width: { size: 100, type: WidthType.PERCENTAGE }, borders: TableBorders.NONE, columnWidths: widths,
    rows: rows.map((r) => new TableRow({ children: r.map((v) => cell(v)) })),
  })
  const footer = doc.blocks.flatMap((b) => (b.kind === 'footer' ? b.lines : []))
  const children = doc.blocks.flatMap((b) => {
    switch (b.kind) {
      case 'text':
        return [new Paragraph({
          alignment: b.align === 'center' ? AlignmentType.CENTER : AlignmentType.LEFT,
          spacing: { after: (b.spaceAfter ?? 6) * 20 },
          children: [new TextRun({ text: b.text, bold: b.bold, size: (b.size ?? BODY_PT) * 2 })],
        })]
      case 'fields':
        return [plain(b.rows.map(([label, value]) => [label, ':', value]), [2800, 300, 5900]), new Paragraph({})]
      case 'signatures':
        return [new Paragraph({}), plain([[b.left.join('\n'), b.right.join('\n')]], [4500, 4500])]
      case 'footer':
        return []
      case 'table': {
        const total = b.widths.reduce((a, w) => a + w, 0)
        return [new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          columnWidths: b.widths.map((w) => Math.round((w / total) * 9000)),
          rows: [new TableRow({ tableHeader: true, children: b.headers.map((h) => cell(h, true)) }), ...b.rows.map((r) => new TableRow({ children: r.map((v) => cell(v)) }))],
        })]
      }
    }
  })
  const orientation = doc.orientation === 'landscape' ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT
  const file = new Document({
    // Cambria, as the Excel files use
    styles: { default: { document: { run: { font: 'Cambria' } } } },
    sections: [{
      properties: { page: { size: { orientation } } },
      footers: footer.length ? { default: new Footer({ children: footer.flatMap((l) => lines(l, { size: FOOTER_PT, center: true })) }) } : undefined,
      children,
    }],
  })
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
  const footer = doc.blocks.flatMap((b) => (b.kind === 'footer' ? b.lines : []))
  const content: Content[] = doc.blocks.flatMap((b): Content[] => {
    switch (b.kind) {
      case 'text':
        return [{ text: b.text, fontSize: b.size ?? BODY_PT, bold: b.bold, alignment: b.align ?? 'left', margin: [0, 0, 0, b.spaceAfter ?? 6] }]
      case 'fields':
        return [{ table: { widths: ['30%', 'auto', '*'], body: b.rows.map(([label, value]) => [label, ':', value]) }, layout: 'noBorders', fontSize: BODY_PT, margin: [0, 0, 0, 8] }]
      case 'signatures':
        return [{ columns: [{ text: b.left.join('\n') }, { text: b.right.join('\n') }], fontSize: BODY_PT, margin: [0, 16, 0, 0], unbreakable: true }]
      case 'footer':
        return []
      case 'table':
        return [{
          table: { headerRows: 1, widths: b.widths.map((w) => `${(w / b.widths.reduce((a, x) => a + x, 0)) * 100}%`), body: [b.headers.map((h) => ({ text: h, bold: true })), ...b.rows] },
          fontSize: BODY_PT,
          margin: [0, 0, 0, 8],
        }]
    }
  })
  const definition: TDocumentDefinitions = {
    pageSize: 'A4', pageOrientation: doc.orientation, content, defaultStyle: { font: 'Roboto' },
    // Room at the bottom for the footer's lines
    pageMargins: footer.length ? [56, 56, 56, 24 + footer.length * FOOTER_PT * 1.4] : 56,
    footer: footer.length ? { text: footer.join('\n'), fontSize: FOOTER_PT, alignment: 'center' } : undefined,
  }
  return new Uint8Array(await pdfmake.createPdf(definition).getBuffer())
}
