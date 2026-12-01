ALTER TABLE "users" ADD COLUMN "password_set_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
-- The last change to the account is the best record of when a chosen password was set. A temporary password still unused
-- starts its 7 days at this release, so none is refused on release day.
UPDATE "users" SET "password_set_at" = CASE WHEN "must_change_password" THEN now() ELSE "updated_at" END;
