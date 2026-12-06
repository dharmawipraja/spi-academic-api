import { sql } from 'drizzle-orm'
import { boolean, check, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core'

// Pengaturan: the one row of values printed on the dokumen kelulusan, plus the running No Sertifikat count (template SPI
// design §5). The migration inserts the row, starting from the template's values.
export const appSettings = pgTable('app_settings', {
  id: boolean().primaryKey().default(true),
  schoolNameId: text().notNull().default('Sekolah Perhotelan Internasional'),
  schoolShortName: text().notNull().default('SPI'),
  schoolNameEn: text().notNull().default('International Hotel School'),
  licenseNumber: text().notNull().default('321/11/2972/DT/DPMPTSP/2019'),
  city: text().notNull().default('Denpasar'),
  directorName: text().notNull().default('Hadi Suyatno, SE'),
  headOfEducationName: text().notNull().default('Ni Made Rai Yeni, S.Fil.H'),
  jurusanLabel: text().notNull().default('Perhotelan'),
  // Named by hand: the snake_case casing would make them program_name_d_1
  programNameD1: text('program_name_d1').notNull().default('Tingkat Dasar Satu Tahun'),
  programNameD2: text('program_name_d2').notNull().default('Tingkat Madya Dua Tahun'),
  programNameD3: text('program_name_d3').notNull().default('Tingkat Utama Tiga Tahun'),
  // One running count that never resets (owner, 2026-12-06); taken at a transkrip's first download
  nextCertificateNumber: integer().notNull().default(1),
  // Null until Admin Sistem or Staf Akademik saves Pengaturan once; transkrip downloads wait for it
  confirmedAt: timestamp({ withTimezone: true }),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('app_settings_single_row', sql`${t.id}`),
  check('app_settings_next_certificate_number_min', sql`${t.nextCertificateNumber} >= 1`),
  check('app_settings_text_format', sql.join(
    [t.schoolNameId, t.schoolShortName, t.schoolNameEn, t.licenseNumber, t.city, t.directorName, t.headOfEducationName, t.jurusanLabel, t.programNameD1, t.programNameD2, t.programNameD3]
      .map((c) => sql`(${c} = btrim(${c}) and length(${c}) between 1 and 200)`),
    sql` and `,
  )),
])
