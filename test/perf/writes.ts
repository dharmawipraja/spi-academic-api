// Times the heavy saves, each on its own fresh clone of the template, since each changes what the next would find.
//   node test/perf/writes.ts <label> [runs]    writes docs/superpowers/2026-12-17-endpoints/<label>-writes.json
// A run: clone, start a process, sign in and warm up on two reads, set up what the save needs (untimed), then time
// the one save. So every run is a save on a connection that hasn't run it yet, as a rare save is in production.
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import { OUT_DIR, prepare, summarize } from './accounts.ts'
import type { Call, Role, Timed } from './accounts.ts'
import { RUN, runOn } from './env.ts'

type Flow = { name: string; role: Role; setup: (h: Awaited<ReturnType<typeof prepare>>) => Promise<Call> }

const studentsSheet = async (count: number) => {
  const ExcelJS = (await import('exceljs')).default
  // Every column of the import template, as the test's (student-import.test.ts) header has them
  const header = ['NIM', 'Nama', 'Gender', 'Tahun masuk', 'Angkatan', 'Program', 'Jurusan', 'Status perkuliahan', 'Total bayar', 'Sudah dibayar', 'Email', 'No HP', 'Kelas', 'Tempat magang', 'Dosen pembimbing', 'NIK', 'Alasan', 'Sejak', 'Asal', 'Mulai magang', 'Kembali dari tempat magang', 'Tempat lahir', 'Tanggal lahir', 'Gelombang masuk']
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Data')
  ws.addRow(header)
  for (let i = 0; i < count; i++) ws.addRow([`26FBS9${String(i).padStart(3, '0')}`, `Mahasiswa Perf ${i}`, i % 2 ? 'L' : 'P', 2026, 26, 'd1', 'FBS', 'in house', '', '', '', '081234567890', '', '', '', '', '', '', '', '', '', 'Denpasar', '2005-07-16', ''])
  return new Uint8Array(await wb.xlsx.writeBuffer())
}
const formOf = (bytes: Uint8Array, name: string) => async () => {
  const body = new FormData()
  body.set('file', new File([Buffer.from(bytes)], name))
  return body
}
const nextTerm = (term: { academic_year: number; kind: string }) =>
  term.kind === 'ganjil'
    ? { academicYear: term.academic_year, kind: 'genap', startsOn: `${term.academic_year + 1}-02-01`, endsOn: `${term.academic_year + 1}-07-31` }
    : { academicYear: term.academic_year + 1, kind: 'ganjil', startsOn: `${term.academic_year + 1}-09-01`, endsOn: `${term.academic_year + 2}-01-31` }
// Buat kelas kuliah for every kelas the plan proposes, as the page's Buat semua does
const generateAll = async (h: Awaited<ReturnType<typeof prepare>>, termId: string): Promise<Call> => {
  const plan = JSON.parse((await h.ok('staf', { path: `/api/class-offerings/plan?termId=${termId}` })).text)
  const cohorts = plan.items.filter((r: { generated: boolean; packageCourses: number }) => !r.generated && r.packageCourses > 0).map((r: { cohort: { id: string }; proposedSemester: number }) => ({ cohortId: r.cohort.id, semester: r.proposedSemester }))
  if (!cohorts.length) throw new Error('The plan proposes no kelas')
  return { method: 'POST', path: '/api/class-offerings/generate', body: { termId, cohorts } }
}

const FLOWS: Flow[] = [
  { name: 'Import mahasiswa, 200 rows', role: 'staf', setup: async () => ({ method: 'POST', path: '/api/students/import', form: formOf(await studentsSheet(200), 'mahasiswa.xlsx') }) },
  {
    name: 'Import nilai, the largest class',
    role: 'staf',
    setup: async (h) => {
      const res = await h.app.request(`/api/class-offerings/${h.ids.offering.id}/nilai/template`, { headers: { Cookie: h.cookies.get('staf')!, Origin: 'http://localhost:5173' } })
      if (res.status !== 200) throw new Error(`nilai template ${res.status}`)
      return { method: 'POST', path: `/api/class-offerings/${h.ids.offering.id}/nilai/import`, form: formOf(new Uint8Array(await res.arrayBuffer()), 'nilai.xlsx') }
    },
  },
  { name: 'Status massal, every In house to Cuti', role: 'staf', setup: async () => ({ method: 'POST', path: '/api/students/bulk-status', body: { target: { filter: { status: ['in_house'] } }, status: 'cuti', reason: 'Perf' } }) },
  { name: 'Luluskan, every In house', role: 'staf', setup: async () => ({ method: 'POST', path: '/api/magang/luluskan', body: { target: { filter: { status: ['in_house'] } } } }) },
  { name: 'Tutup semester', role: 'staf', setup: async (h) => ({ method: 'POST', path: `/api/terms/${h.ids.term.id}/close` }) },
  {
    name: 'Buat kelas kuliah, every kelas of the next semester',
    role: 'staf',
    setup: async (h) => {
      const term = JSON.parse((await h.ok('staf', { method: 'POST', path: '/api/terms', body: nextTerm(h.ids.term as never) })).text)
      return generateAll(h, term.id)
    },
  },
  {
    name: 'Mulai semester (the next one, its classes made)',
    role: 'staf',
    setup: async (h) => {
      const term = JSON.parse((await h.ok('staf', { method: 'POST', path: '/api/terms', body: nextTerm(h.ids.term as never) })).text)
      await h.ok('staf', await generateAll(h, term.id))
      await h.ok('staf', { method: 'POST', path: `/api/terms/${h.ids.term.id}/close` })
      return { method: 'POST', path: `/api/terms/${term.id}/activate` }
    },
  },
]

async function once(flowIndex: number, out: string) {
  const h = await prepare()
  const flow = FLOWS[flowIndex]!
  await h.ok('staf', { path: '/api/students' })
  await h.ok('staf', { path: '/api/terms' })
  const call = await flow.setup(h)
  const r: Timed = await h.ok(flow.role, call)
  writeFileSync(out, JSON.stringify({ ...r, route: `${call.method ?? 'GET'} ${call.path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id').split('?')[0]}`, answer: r.text.slice(0, 400) }))
  await h.end()
}

const [mode, ...rest] = process.argv.slice(2)
if (mode === 'once') await once(Number(rest[0]), rest[1]!)
else {
  if (!mode) throw new Error('node test/perf/writes.ts <label> [runs]')
  const runs = Number(rest[0] ?? 5)
  const only = process.env.PERF_ONLY
  const results = []
  for (const [i, flow] of FLOWS.entries()) {
    if (only && !flow.name.includes(only)) continue
    const timed = []
    let route = ''
    let answer = ''
    for (let k = 0; k < runs; k++) {
      runOn(RUN, 'test/perf/seed.ts', ['clone', ...(process.env.PERF_DB_SET ? process.env.PERF_DB_SET.split(',') : [])])
      const tmp = `.tmp/perf-write-${i}.json`
      runOn(RUN, 'test/perf/writes.ts', ['once', String(i), tmp])
      const r = JSON.parse(readFileSync(tmp, 'utf8'))
      rmSync(tmp)
      route = r.route
      answer = r.answer
      timed.push(r)
    }
    results.push({ ...summarize(flow.name, route, timed), answer })
    console.log(`${flow.name}: ${results.at(-1)!.medianMs} ms`)
  }
  writeFileSync(`${OUT_DIR}/${mode}-writes.json`, JSON.stringify(results, null, 2) + '\n')
}
