-- rollback-safe: v1.6.4 took cohorts.level and this key out of schema.ts and never names them; only v1.6.3, two releases back, selected whole kelas rows
ALTER TABLE "cohorts" DROP CONSTRAINT "cohorts_jurusan_level_year_wave_label_key";--> statement-breakpoint
-- rollback-safe: v1.6.4 took cohorts.level out of schema.ts and never reads or writes it
ALTER TABLE "cohorts" DROP COLUMN "level";