import { sql } from 'drizzle-orm'
import type { SQLWrapper } from 'drizzle-orm'
import { check, date, pgEnum, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'

// A name as the unique index reads it: case, outer spaces and runs of spaces don't count. The one place this is written.
export const nameKey = (name: SQLWrapper) => sql`lower(regexp_replace(btrim(${name}), '\\s+', ' ', 'g'))`

export const partnerTypeEnum = pgEnum('partner_type', ['restaurant', 'hotel'])

// SPI's partners (mitra): one row per partner, carrying its current MoU
export const partners = pgTable('partners', {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull(),
  type: partnerTypeEnum().notNull(),
  // The MoU's term, as calendar dates
  startDate: date({ mode: 'string' }).notNull(),
  endDate: date({ mode: 'string' }).notNull(),
  // The Mitra's Alamat, one free-text field, and the name of its PIC (person in charge), SPI's contact there; both optional
  address: text(),
  picName: text(),
  // The MoU document in Google Drive: set together by an upload, null before the first one
  mouDriveId: text(),
  mouName: text(),
  mouUploadedAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('partners_term', sql`${t.endDate} >= ${t.startDate}`),
  // One Mitra per name, whatever the case or spacing
  uniqueIndex('partners_name_unique').on(nameKey(t.name)),
])
