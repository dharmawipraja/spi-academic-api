-- rollback-safe: v1.6.12 took it out of schema.ts and never names it, so the release before this one works without it
ALTER TABLE "wisuda_records" DROP COLUMN "lulus_via";--> statement-breakpoint
-- rollback-safe: v1.6.12 took it out of schema.ts and never names it, so the release before this one works without it
DROP TYPE "public"."lulus_via";