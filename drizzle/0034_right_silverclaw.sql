CREATE TABLE "deleted_meetings" (
	"offering_id" uuid NOT NULL,
	"original_date" date NOT NULL,
	"original_starts_at" time NOT NULL,
	CONSTRAINT "deleted_meetings_offering_id_original_date_original_starts_at_pk" PRIMARY KEY("offering_id","original_date","original_starts_at")
);
--> statement-breakpoint
ALTER TABLE "deleted_meetings" ADD CONSTRAINT "deleted_meetings_offering_id_class_offerings_id_fk" FOREIGN KEY ("offering_id") REFERENCES "public"."class_offerings"("id") ON DELETE cascade ON UPDATE no action;