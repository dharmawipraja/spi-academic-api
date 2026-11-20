import { sql } from 'drizzle-orm'
import { check, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'

// The fixed list of rooms a jadwal picks from (the owner, 2026-11-20), so a clash in one room can be seen
export const rooms = pgTable('rooms', {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  // "Lab 1" and "lab 1" are one room
  uniqueIndex('rooms_name_key').on(sql`lower(${t.name})`),
  check('rooms_name_trimmed', sql`${t.name} = btrim(${t.name}) and ${t.name} <> ''`),
])
