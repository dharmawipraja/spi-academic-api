import { boolean, index, pgEnum, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { ROLES } from '../../types.ts'

export const roleEnum = pgEnum('role', ROLES)

export const users = pgTable('users', {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull(),
  // Always stored lowercase; the services normalize before writing
  email: text().unique(),
  passwordHash: text().notNull(),
  mustChangePassword: boolean().notNull().default(true),
  isActive: boolean().notNull().default(true),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
})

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
