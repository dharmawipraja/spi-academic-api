import { verify } from '@node-rs/argon2'
import { expect, test, vi } from 'vitest'
import { DUMMY_HASH, UNUSABLE_PASSWORD_HASH, verifyPassword } from '../src/lib/passwords.ts'

vi.mock('@node-rs/argon2', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@node-rs/argon2')>()
  return { ...mod, verify: vi.fn(mod.verify) }
})

test('the unusable marker is rejected after one argon2 verify against the dummy hash', async () => {
  vi.mocked(verify).mockClear()
  expect(await verifyPassword(UNUSABLE_PASSWORD_HASH, 'x')).toBe(false)
  expect(verify).toHaveBeenCalledOnce()
  expect(verify).toHaveBeenCalledWith(DUMMY_HASH, 'x')
})
