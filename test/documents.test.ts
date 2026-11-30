import JSZip from 'jszip'
import { expect, test } from 'vitest'
import { renderDocx, renderPdf } from '../src/lib/documents.ts'
import type { Doc } from '../src/lib/documents.ts'

// The two renderers of a dokumen kelulusan: the same description becomes a .docx and a .pdf

const doc: Doc = {
  orientation: 'landscape',
  blocks: [
    { kind: 'text', text: 'SERTIFIKAT', size: 28, bold: true, align: 'center' },
    // Latin Extended: a Balinese name must not break either file
    { kind: 'text', text: 'Ṇyoman Ayu' },
    { kind: 'table', headers: ['Kode', 'Nilai'], rows: [['MK101', '-']], widths: [1, 1] },
  ],
}

test('renderDocx writes a Word file holding the text, the table and the page orientation', async () => {
  const bytes = await renderDocx(doc)
  expect(Buffer.from(bytes.subarray(0, 2)).toString()).toBe('PK')
  const xml = await (await JSZip.loadAsync(bytes)).file('word/document.xml')!.async('string')
  for (const s of ['SERTIFIKAT', 'Ṇyoman Ayu', 'Kode', 'MK101']) expect(xml).toContain(s)
  expect(xml).toContain('w:orient="landscape"')
})

test('renderPdf writes a PDF of the same description', async () => {
  const bytes = await renderPdf(doc)
  expect(Buffer.from(bytes.subarray(0, 5)).toString()).toBe('%PDF-')
  expect(bytes.length).toBeGreaterThan(1000)
})
