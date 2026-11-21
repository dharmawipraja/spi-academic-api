CREATE TABLE "class_meetings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"offering_id" uuid NOT NULL,
	"original_date" date NOT NULL,
	"original_starts_at" time NOT NULL,
	"date" date NOT NULL,
	"starts_at" time NOT NULL,
	"ends_at" time NOT NULL,
	"room_id" uuid,
	"edited" boolean DEFAULT false NOT NULL,
	"cancelled_reason" text,
	"needs_check" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "class_meetings_time_order" CHECK ("class_meetings"."ends_at" > "class_meetings"."starts_at"),
	CONSTRAINT "class_meetings_reason" CHECK ("class_meetings"."cancelled_reason" is null or btrim("class_meetings"."cancelled_reason") <> '')
);
--> statement-breakpoint
CREATE TABLE "meeting_lecturers" (
	"meeting_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	CONSTRAINT "meeting_lecturers_meeting_id_user_id_pk" PRIMARY KEY("meeting_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "class_meetings" ADD CONSTRAINT "class_meetings_offering_id_class_offerings_id_fk" FOREIGN KEY ("offering_id") REFERENCES "public"."class_offerings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "class_meetings" ADD CONSTRAINT "class_meetings_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_lecturers" ADD CONSTRAINT "meeting_lecturers_meeting_id_class_meetings_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."class_meetings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_lecturers" ADD CONSTRAINT "meeting_lecturers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "class_meetings_offering_date" ON "class_meetings" USING btree ("offering_id","date");--> statement-breakpoint
CREATE INDEX "class_meetings_date" ON "class_meetings" USING btree ("date");