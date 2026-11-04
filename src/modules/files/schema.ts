import { integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { users } from '../auth/schema.ts'

export const files = pgTable('files', {
  id: uuid().primaryKey().defaultRandom(),
  ownerId: uuid().notNull().references(() => users.id, { onDelete: 'restrict' }),
  purpose: text().notNull(),
  originalName: text().notNull(),
  mimeType: text().notNull(),
  sizeBytes: integer().notNull(),
  // Relative to UPLOAD_DIR, so the directory can move without rewriting rows
  storagePath: text().notNull().unique('files_storage_path_unique'),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
})

export type FileRecord = typeof files.$inferSelect
