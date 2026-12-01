ALTER TABLE "users" ADD COLUMN "password_set_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
-- The last change to the account is the best record of when its password was set, and never earlier than that
UPDATE "users" SET "password_set_at" = "updated_at";
