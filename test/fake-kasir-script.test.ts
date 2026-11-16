import { afterEach, expect, test } from 'vitest'
import { createKasir } from '../src/lib/kasir.ts'
import { startFakeKasir } from '../src/scripts/fake-kasir.ts'
import { makeStudent } from './helpers.ts'

const KEY = 'a'.repeat(64)
let stop: (() => Promise<void>) | undefined
afterEach(async () => {
  await stop?.()
  stop = undefined
})
const start = async () => {
  const fake = await startFakeKasir({ databaseUrl: process.env.DATABASE_URL!, port: 0, apiKey: KEY })
  stop = fake.close
  return fake
}

test('serves the database students and the kit extras through the real client', async () => {
  await makeStudent({ nim: '26FBS1001', name: 'Ayu Lestari', jurusan: 'FBS', level: 'd1', totalFee: 20_000_000, outstandingBalance: 5_000_000 })
  const { url } = await start()
  const kasir = createKasir({ url, apiKey: KEY })
  expect((await kasir.all()).find((a) => a.nim === '26FBS1001')).toEqual({ nim: '26FBS1001', name: 'Ayu Lestari', totalFee: 20_000_000, paidAmount: 15_000_000 })
  expect(await kasir.find('26FBS1009')).toEqual({ nim: '26FBS1009', name: 'Ni Kadek Ayu Suryani', totalFee: 20_000_000, paidAmount: 5_000_000 })
  expect(await kasir.find('26FBS1099')).toMatchObject({ totalFee: 0, paidAmount: 2_500_000 })
  expect(await kasir.find('00NOPE0000')).toBeNull()
})

test('a null total is sent as 0, and a student with no paid amount is left out', async () => {
  await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1', totalFee: null })
  const { url } = await start()
  expect((await createKasir({ url, apiKey: KEY }).all()).find((a) => a.nim === '26FBS1002')).toBeUndefined()
})

test('a wrong key is refused, and so is anything but GET', async () => {
  const { url } = await start()
  await expect(createKasir({ url, apiKey: 'b'.repeat(64) }).all()).rejects.toThrow()
  const bad = await fetch(url, { headers: { 'X-Api-Key': 'b'.repeat(64) } })
  expect([bad.status, await bad.json()]).toEqual([401, { error: 'unauthorized' }])
  expect((await fetch(url, { method: 'POST', headers: { 'X-Api-Key': KEY } })).status).toBe(405)
})

test('a kit NIM that staff have created is listed once, with the database figures', async () => {
  await makeStudent({ nim: '26FBS1009', name: 'Ni Kadek Ayu Suryani', jurusan: 'FBS', level: 'd1', totalFee: 20_000_000, outstandingBalance: 1_000_000 })
  const { url } = await start()
  const kasir = createKasir({ url, apiKey: KEY })
  expect(await kasir.find('26FBS1009')).toEqual({ nim: '26FBS1009', name: 'Ni Kadek Ayu Suryani', totalFee: 20_000_000, paidAmount: 19_000_000 })
  expect((await kasir.all()).filter((a) => a.nim === '26FBS1009')).toHaveLength(1)
})
