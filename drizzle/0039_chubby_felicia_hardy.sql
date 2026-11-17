-- Drops freely: there is no data to protect (spec §15), and a later task squashes every migration into one baseline.
-- Magang dates can't be before 2000 (a typo such as 0202); the table says so.
ALTER TABLE "magang" ADD CONSTRAINT "magang_started_floor" CHECK ("magang"."started_on" >= '2000-01-01');--> statement-breakpoint
ALTER TABLE "magang" ADD CONSTRAINT "magang_ended_floor" CHECK ("magang"."ended_on" >= '2000-01-01');--> statement-breakpoint
ALTER TABLE "magang_places" ADD CONSTRAINT "magang_places_since_floor" CHECK ("magang_places"."since" >= '2000-01-01');