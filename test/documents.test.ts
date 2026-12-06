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
    { kind: 'fields', rows: [['Nama', 'Ṇyoman Ayu'], ['Nomor Induk', '1666.24.07.2023']] },
    // A cell's second line (the English name under the Indonesian one) is its own paragraph
    { kind: 'table', headers: ['Kode', 'Nilai'], rows: [['Tata Hidangan 1\nFood and Beverage Service 1', '-']], widths: [1, 1] },
    { kind: 'signatures', left: ['Mengetahui,', '', 'Hadi Suyatno, SE'], right: ['Denpasar, 10 Agustus 2026', '', 'Ni Made Rai Yeni, S.Fil.H'] },
    { kind: 'footer', lines: ['LEMBAGA PELATIHAN KERJA', 'Ijin Operasional No. : 321/11/2972/DT/DPMPTSP/2019'] },
  ],
}

test('renderDocx writes a Word file in Cambria holding the text, fields, table, signatures, page footer and orientation', async () => {
  const bytes = await renderDocx(doc)
  expect(Buffer.from(bytes.subarray(0, 2)).toString()).toBe('PK')
  const zip = await JSZip.loadAsync(bytes)
  const xml = await zip.file('word/document.xml')!.async('string')
  for (const s of ['SERTIFIKAT', 'Ṇyoman Ayu', 'Nomor Induk', '1666.24.07.2023', 'Kode', 'Mengetahui,', 'Hadi Suyatno, SE', 'Ni Made Rai Yeni, S.Fil.H']) expect(xml).toContain(s)
  expect(xml).toContain('>Tata Hidangan 1</w:t>')
  expect(xml).toContain('>Food and Beverage Service 1</w:t>')
  expect(xml).toContain('w:orient="landscape"')
  // The footer is the page's, not body text
  expect(xml).not.toContain('LEMBAGA PELATIHAN KERJA')
  const footers = await Promise.all(zip.file(/^word\/footer\d*\.xml$/).map((f) => f.async('string')))
  expect(footers.join('')).toContain('321/11/2972/DT/DPMPTSP/2019')
  expect(await zip.file('word/styles.xml')!.async('string')).toContain('Cambria')
})

test('a table can be set smaller than the body text, in Word as in the PDF', async () => {
  const small: Doc = { orientation: 'portrait', blocks: [{ kind: 'table', headers: ['No'], rows: [['1.']], widths: [1], size: 9 }] }
  // Word sizes are half-points
  expect(await (await JSZip.loadAsync(await renderDocx(small))).file('word/document.xml')!.async('string')).toContain('<w:sz w:val="18"/>')
  expect(Buffer.from((await renderPdf(small)).subarray(0, 5)).toString()).toBe('%PDF-')
})

test('renderPdf writes a PDF of the same description', async () => {
  const bytes = await renderPdf(doc)
  expect(Buffer.from(bytes.subarray(0, 5)).toString()).toBe('%PDF-')
  expect(bytes.length).toBeGreaterThan(1000)
})
