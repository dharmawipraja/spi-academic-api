-- The previous release never writes a total without a paid amount, so it keeps working on the looser checks.
ALTER TABLE "students" DROP CONSTRAINT "students_paid_within_total";--> statement-breakpoint
ALTER TABLE "students" DROP CONSTRAINT "students_paid_needs_total";--> statement-breakpoint
ALTER TABLE "students" ADD CONSTRAINT "students_total_needs_paid" CHECK ("students"."total_fee" is null or "students"."paid_amount" is not null);