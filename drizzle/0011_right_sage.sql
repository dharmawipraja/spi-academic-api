-- rollback-safe: re-added below with weight_sikap; the previous release writes no Sikap, which defaults to 0
ALTER TABLE "courses" DROP CONSTRAINT "courses_weights_range";--> statement-breakpoint
-- rollback-safe: re-added below with weight_sikap; the four weights of the previous release still add up to 100 with Sikap 0; after a rollback it cannot change the weights of a course whose Sikap is set
ALTER TABLE "courses" DROP CONSTRAINT "courses_weights_sum_100";--> statement-breakpoint
ALTER TABLE "courses" ADD COLUMN "weight_sikap" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "courses" ADD CONSTRAINT "courses_weights_range" CHECK ("courses"."weight_kehadiran" between 0 and 100 and "courses"."weight_tugas" between 0 and 100 and "courses"."weight_sikap" between 0 and 100 and "courses"."weight_praktik" between 0 and 100 and "courses"."weight_ujian" between 0 and 100);--> statement-breakpoint
ALTER TABLE "courses" ADD CONSTRAINT "courses_weights_sum_100" CHECK ("courses"."weight_kehadiran" + "courses"."weight_tugas" + "courses"."weight_sikap" + "courses"."weight_praktik" + "courses"."weight_ujian" = 100);