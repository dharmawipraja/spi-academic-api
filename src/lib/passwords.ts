import { randomInt } from 'node:crypto'
import { hash, verify } from '@node-rs/argon2'

export const hashPassword = (plain: string): Promise<string> => hash(plain)

// Stored for accounts that cannot log in yet; an admin password reset writes a real hash
export const UNUSABLE_PASSWORD_HASH = '!unusable'

export async function verifyPassword(hashed: string, plain: string): Promise<boolean> {
  if (hashed === UNUSABLE_PASSWORD_HASH) return false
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
