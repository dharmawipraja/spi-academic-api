ALTER TABLE "student_profiles" ALTER COLUMN "total_fee" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "student_profiles" ALTER COLUMN "total_fee" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "student_profiles" ALTER COLUMN "paid_amount" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "student_profiles" ALTER COLUMN "paid_amount" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "student_profiles" ALTER COLUMN "outstanding_balance" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_paid_needs_total" CHECK (("student_profiles"."total_fee" is null) = ("student_profiles"."paid_amount" is null));