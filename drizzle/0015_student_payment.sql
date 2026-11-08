ALTER TABLE "student_profiles" ADD COLUMN "total_fee" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "paid_amount" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Rows from before: what was left to pay becomes the total, with nothing paid yet, so Sisa bayar reads the same
UPDATE "student_profiles" SET "total_fee" = "outstanding_balance";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_balance_min";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "outstanding_balance";--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "outstanding_balance" bigint GENERATED ALWAYS AS ("total_fee" - "paid_amount") STORED NOT NULL;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_paid_min" CHECK ("student_profiles"."paid_amount" >= 0);--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_paid_within_total" CHECK ("student_profiles"."paid_amount" <= "student_profiles"."total_fee");
