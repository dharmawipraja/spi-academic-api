// A stand-in for Kasir SPI's api_akademik.php, for DEV and the PRACTICE COPY ONLY. Never run it in production.
// It answers from the database it is pointed at: every student with a paid amount, with that student's current figures
// (a null total goes out as 0, as kasir does), so a sync never changes a seeded student. EXTRA adds the accounts the
// usability kit needs. It speaks the real contract: GET with X-Api-Key, `?nim=`, 401, 405, 500.
//   pnpm kasir:fake   listens on 127.0.0.1:3199, key from KASIR_API_KEY, database from DATABASE_URL
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { timingSafeEqual } from 'node:crypto'
import postgres from 'postgres'

type Account = { nim: string; name: string; totalFee: number; paidAmount: number }

const EXTRA: Account[] = [
  { nim: '26FBS1009', name: 'Ni Kadek Ayu Suryani', totalFee: 20_000_000, paidAmount: 5_000_000 },
  { nim: '26HK1005', name: 'Ni Wayan Sukerti', totalFee: 20_000_000, paidAmount: 10_000_000 },
  { nim: '26HK1006', name: 'I Gusti Ngurah Rai', totalFee: 20_000_000, paidAmount: 20_000_000 },
  { nim: '26FBS1099', name: 'Mahasiswa Baru Kasir', totalFee: 0, paidAmount: 2_500_000 },
]

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

export async function startFakeKasir(opts: { databaseUrl: string; port: number; apiKey: string }): Promise<{ url: string; close(): Promise<void> }> {
  const sqlClient = postgres(opts.databaseUrl, { onnotice: () => {} })
  const send = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
  }
  const server = createServer((req, res) => {
    void (async () => {
      if (req.method !== 'GET') return send(res, 405, { error: 'method' })
      const key = req.headers['x-api-key']
      if (typeof key !== 'string' || !same(key, opts.apiKey)) return send(res, 401, { error: 'unauthorized' })
      try {
        const rows = await sqlClient<{ nim: string; name: string; total: string | null; paid: string }[]>`
          select s.nim, u.name, s.total_fee as total, s.paid_amount as paid
          from students s join users u on u.id = s.user_id where s.paid_amount is not null`
        const fromDb = rows.map((r) => ({ nim: r.nim, name: r.name, totalFee: Number(r.total ?? 0), paidAmount: Number(r.paid) }))
        // The database row wins: once staff create an EXTRA student, a second entry would make the NIM listed twice
        const have = new Set(fromDb.map((r) => r.nim))
        let students: Account[] = [...fromDb, ...EXTRA.filter((e) => !have.has(e.nim))]
        const nim = new URL(req.url ?? '/', 'http://x').searchParams.get('nim')
        if (nim !== null) students = students.filter((s) => s.nim === nim)
        send(res, 200, { students })
      } catch (err) {
        console.error(err)
        send(res, 500, { error: 'server' })
      }
    })()
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(opts.port, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await sqlClient.end()
    },
  }
}

if (import.meta.main) {
  const { DATABASE_URL, KASIR_API_KEY } = process.env
  if (!DATABASE_URL || !KASIR_API_KEY) throw new Error('DATABASE_URL and KASIR_API_KEY must be set')
  const fake = await startFakeKasir({ databaseUrl: DATABASE_URL, port: 3199, apiKey: KASIR_API_KEY })
  console.log(`Fake kasir on ${fake.url}`)
}
