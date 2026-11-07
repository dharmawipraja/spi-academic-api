import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { db } from '../src/db/client.ts'
import { sessions } from '../src/modules/auth/schema.ts'
import { createSession, deleteExpiredSessions } from '../src/modules/auth/sessions.ts'
import { createUser } from './helpers.ts'

test('expired sessions are deleted, with their IP and browser, and live ones are kept', async () => {
  const user = await createUser()
  await createSession(user.id, { ip: '10.0.0.1', userAgent: 'live' })
  await createSession(user.id, { ip: '10.0.0.2', userAgent: 'expired' })
  await db.update(sessions).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(sessions.userAgent, 'expired'))

  expect(await deleteExpiredSessions()).toBe(1)
  expect(await db.select({ userAgent: sessions.userAgent }).from(sessions)).toEqual([{ userAgent: 'live' }])
})
