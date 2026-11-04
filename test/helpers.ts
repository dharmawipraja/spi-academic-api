import { randomUUID } from 'node:crypto'
import type { OpenAPIHono } from '@hono/zod-openapi'
import { db } from '../src/db/client.ts'
import { hashPassword } from '../src/lib/passwords.ts'
import { userRoles, users } from '../src/modules/auth/schema.ts'
import type { AppEnv, Role } from '../src/types.ts'

export async function createUser(opts: { name?: string; email?: string; password?: string; roles?: Role[]; mustChangePassword?: boolean; isActive?: boolean } = {}) {
  const email = opts.email ?? `${randomUUID()}@test.local`
  const password = opts.password ?? 'rahasia-123'
  const [u] = await db
    .insert(users)
    .values({
      name: opts.name ?? 'Test User',
      email,
      passwordHash: await hashPassword(password),
      mustChangePassword: opts.mustChangePassword ?? false,
      isActive: opts.isActive ?? true,
    })
    .returning({ id: users.id })
  const roles = opts.roles ?? []
  if (roles.length) await db.insert(userRoles).values(roles.map((role) => ({ userId: u.id, role })))
  return { id: u.id, email, password }
}

export function call(
  app: OpenAPIHono<AppEnv>,
  method: string,
  path: string,
  opts: { cookie?: string; json?: unknown; origin?: string | null } = {},
): Promise<Response> {
  const headers: Record<string, string> = {}
  if (opts.origin !== null) headers.Origin = opts.origin ?? 'http://localhost:5173'
  if (opts.cookie) headers.Cookie = opts.cookie
  if (opts.json !== undefined) headers['Content-Type'] = 'application/json'
  return Promise.resolve(app.request(path, { method, headers, body: opts.json === undefined ? undefined : JSON.stringify(opts.json) }))
}

export async function loginAs(app: OpenAPIHono<AppEnv>, user: { email: string; password: string }): Promise<string> {
  const res = await call(app, 'POST', '/api/auth/login', { json: { identifier: user.email, password: user.password } })
  if (res.status !== 200) throw new Error(`loginAs failed: ${res.status}`)
  return res.headers.get('set-cookie')!.split(';')[0]
}
