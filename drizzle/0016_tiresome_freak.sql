ALTER TABLE "terms" ADD COLUMN "started_at" timestamp with time zone;--> statement-breakpoint
-- Hand-written: a term that is active or closed, or was ever activated (a term.activated audit row), has started; from its
-- first activation when the audit log has one
UPDATE "terms" SET "started_at" = coalesce((SELECT min(a."created_at") FROM "audit_logs" a WHERE a."action" = 'term.activated' AND a."entity_type" = 'term' AND a."entity_id" = "terms"."id"::text), "updated_at")
WHERE "started_at" IS NULL AND ("is_active" OR "closed_at" IS NOT NULL OR EXISTS (SELECT 1 FROM "audit_logs" a WHERE a."action" = 'term.activated' AND a."entity_type" = 'term' AND a."entity_id" = "terms"."id"::text));
