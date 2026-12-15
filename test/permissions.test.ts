// Every operation that changes something, as every role and signed out, against test/permission-table.ts.
// Ids are made up and bodies empty: an allowed role then gets a 4xx about the input, never 401 or 403.
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { ROLES } from '../src/types.ts'
import type { Role } from '../src/types.ts'
import { createUser, loginAs, makeStudent } from './helpers.ts'
import { PERMISSIONS } from './permission-table.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
type Op = { requestBody?: { content: Record<string, unknown> } }
const spec = JSON.parse(readFileSync('openapi.json', 'utf8')) as { paths: Record<string, Record<string, Op>> }
const WRITES = Object.entries(spec.paths).flatMap(([path, ops]) => Object.entries(ops).filter(([m]) => ['post', 'put', 'patch', 'delete'].includes(m)).map(([m, op]) => ({ key: `${m.toUpperCase()} ${path}`, op })))

test('every operation that changes something has a row, and every row an operation', () => {
  expect(PERMISSIONS.map((p) => p.op).sort()).toEqual(WRITES.map((w) => w.key).sort())
})

const send = (key: string, cookie?: string) => {
  const [method, template] = key.split(' ')
  const path = defined(template, `the path of ${key}`).replace('{level}', 'd1').replace('{semester}', '1').replace(/\{[^}]+\}/g, () => randomUUID())
  const multipart = !!WRITES.find((w) => w.key === key)!.op.requestBody?.content['multipart/form-data']
  const headers: Record<string, string> = { Origin: 'http://localhost:5173', ...(cookie ? { Cookie: cookie } : {}), ...(multipart ? {} : { 'Content-Type': 'application/json' }) }
  return app.request(path, { method, headers, body: multipart ? new FormData() : '{}' })
}

test('each role can use exactly the operations its row allows; signed out, none but logging in', async () => {
  const cookies = new Map<Role, string>()
  for (const role of ROLES) {
    // A mahasiswa signs in through a student record; any other role is an account with that one role
    const user = role === 'mahasiswa' ? await makeStudent({ nim: '26FBS9001', jurusan: 'FBS', level: 'd1' }) : await createUser({ roles: [role] })
    cookies.set(role, await loginAs(app, user))
  }
  const wrong: string[] = []
  // Logging out ends the session, so it runs last
  const LOGOUT = 'POST /api/auth/logout'
  for (const p of [...PERMISSIONS].sort((a, b) => Number(a.op === LOGOUT) - Number(b.op === LOGOUT))) {
    const out = (await send(p.op)).status
    if (p.roles === 'anyone' ? out === 401 || out === 403 : out !== 401) wrong.push(`${p.op} signed out -> ${out}`)
    if (p.roles === 'anyone') continue
    for (const role of ROLES) {
      const status = (await send(p.op, cookies.get(role))).status
      const allowed = p.roles === 'signed-in' || p.roles.includes(role)
      if (allowed ? status === 401 || status === 403 : status !== 403) wrong.push(`${p.op} as ${role} -> ${status} (${allowed ? 'should be allowed' : 'should be 403'})`)
    }
  }
  expect(wrong).toEqual([])
}, 120_000)
