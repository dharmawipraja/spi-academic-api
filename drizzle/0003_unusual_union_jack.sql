CREATE TABLE "rooms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rooms_name_trimmed" CHECK ("rooms"."name" = btrim("rooms"."name") and "rooms"."name" <> '')
);
--> statement-breakpoint
ALTER TABLE "offering_slots" ADD COLUMN "room_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "rooms_name_key" ON "rooms" USING btree (lower("name"));--> statement-breakpoint
ALTER TABLE "offering_slots" ADD CONSTRAINT "offering_slots_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- Hand-written: the rooms typed so far become the room list (one per name, ignoring case and spaces), and each jadwal
-- row points at its room
INSERT INTO "rooms" ("name") SELECT DISTINCT ON (lower(btrim("room"))) btrim("room") FROM "offering_slots" WHERE btrim(coalesce("room", '')) <> '' ORDER BY lower(btrim("room")), btrim("room");--> statement-breakpoint
UPDATE "offering_slots" s SET "room_id" = r."id", "room" = r."name" FROM "rooms" r WHERE lower(btrim(s."room")) = lower(r."name");
