import { sql } from 'drizzle-orm'
import { boolean, check, index, pgEnum, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { ROLES } from '../../types.ts'

export const roleEnum = pgEnum('role', ['admin_sistem', 'staf_akademik', 'pimpinan', 'dosen', 'mahasiswa', 'calon_mahasiswa'])

export const users = pgTable('users', {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull(),
  // Always stored lowercase and trimmed: the services normalize, and users_email_normalized enforces it
  email: text().unique(),
  // Stored as lib/fields.ts Phone normalizes it (0... or +62...). Staff may leave it empty; a student may not, which a
  // trigger holds because the rule spans two tables (migration 0031).
  phone: text(),
  passwordHash: text().notNull(),
  mustChangePassword: boolean().notNull().default(true),
  // When the password was last set; a temporary one (mustChangePassword) stops working 7 days on
  passwordSetAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  isActive: boolean().notNull().default(true),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('users_email_normalized', sql`${t.email} = lower(btrim(${t.email}))`),
  check('users_phone_format', sql`${t.phone} ~ '^([+]62|0)[0-9]{8,13}$'`),
])

export const userRoles = pgTable('user_roles', {
  userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
  role: roleEnum().notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.role] })])

export const sessions = pgTable('sessions', {
  id: text().primaryKey(), // SHA-256 hex of the token
  userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp({ withTimezone: true }).notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  ip: text(),
  userAgent: text(),
}, (t) => [index().on(t.userId)])
