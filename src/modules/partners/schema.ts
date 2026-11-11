import { sql } from 'drizzle-orm'
import { check, date, pgEnum, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'

export const partnerTypeEnum = pgEnum('partner_type', ['restaurant', 'hotel'])

// SPI's partners (mitra): one row per partner, carrying its current MoU
export const partners = pgTable('partners', {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull(),
  type: partnerTypeEnum().notNull(),
  // The MoU's term, as calendar dates
  startDate: date({ mode: 'string' }).notNull(),
  endDate: date({ mode: 'string' }).notNull(),
  // The MoU document in Google Drive: set together by an upload, null before the first one
  mouDriveId: text(),
  mouName: text(),
  mouUploadedAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [check('partners_term', sql`${t.endDate} >= ${t.startDate}`)])
