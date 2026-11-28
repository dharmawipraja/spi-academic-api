ALTER TABLE "magang" ADD COLUMN "magang_score" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "magang_scored_by_id" uuid;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "magang_scored_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "examiner_id" uuid;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "tugas_akhir_score" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "tugas_akhir_scored_by_id" uuid;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "tugas_akhir_scored_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "magang" ADD CONSTRAINT "magang_magang_scored_by_id_users_id_fk" FOREIGN KEY ("magang_scored_by_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "magang" ADD CONSTRAINT "magang_examiner_id_users_id_fk" FOREIGN KEY ("examiner_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "magang" ADD CONSTRAINT "magang_tugas_akhir_scored_by_id_users_id_fk" FOREIGN KEY ("tugas_akhir_scored_by_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "magang" ADD CONSTRAINT "magang_scores_range" CHECK ("magang"."magang_score" between 0 and 100 and "magang"."tugas_akhir_score" between 0 and 100);