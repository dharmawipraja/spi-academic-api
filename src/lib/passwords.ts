import { randomInt } from 'node:crypto'
import { hash, verify } from '@node-rs/argon2'

export const hashPassword = (plain: string): Promise<string> => hash(plain)

// Stored for accounts that cannot log in yet; an admin password reset writes a real hash
export const UNUSABLE_PASSWORD_HASH = '!unusable'

// Verified against when there is no real hash, so a failed login always costs one argon2 verify
export const DUMMY_HASH = await hashPassword('dummy-password-for-timing')

export async function verifyPassword(hashed: string, plain: string): Promise<boolean> {
  if (hashed === UNUSABLE_PASSWORD_HASH) {
    // same cost as a wrong password, so timing doesn't reveal a student with no login yet
    await verify(DUMMY_HASH, plain).catch(() => false)
    return false
  }
  try {
    return await verify(hashed, plain)
  } catch {
    return false // malformed hash
  }
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'

export const generateTempPassword = (): string =>
  Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')

export async function newTemporaryPassword(): Promise<{ temporaryPassword: string; passwordHash: string }> {
  const temporaryPassword = generateTempPassword()
  return { temporaryPassword, passwordHash: await hashPassword(temporaryPassword) }
}
