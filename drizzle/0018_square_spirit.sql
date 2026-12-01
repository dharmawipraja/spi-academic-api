CREATE TABLE "tugas_akhir" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"student_profile_id" uuid NOT NULL,
	"drive_id" text,
	"name" text,
	"received_on" date,
	"received_at" timestamp with time zone,
	"examiner_id" uuid,
	"score" numeric(5, 2),
	"scored_by_id" uuid,
	"scored_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tugas_akhir_studentProfileId_unique" UNIQUE("student_profile_id"),
	CONSTRAINT "tugas_akhir_score_range" CHECK ("tugas_akhir"."score" between 0 and 100),
	CONSTRAINT "tugas_akhir_document_whole" CHECK (("tugas_akhir"."drive_id" is null) = ("tugas_akhir"."name" is null) and ("tugas_akhir"."drive_id" is null) = ("tugas_akhir"."received_on" is null)
    and ("tugas_akhir"."drive_id" is null) = ("tugas_akhir"."received_at" is null)),
	CONSTRAINT "tugas_akhir_score_needs_document" CHECK ("tugas_akhir"."score" is null or ("tugas_akhir"."drive_id" is not null and "tugas_akhir"."examiner_id" is not null))
);
--> statement-breakpoint
-- rollback-safe: the view keeps every column the previous release reads; new columns are appended
DROP VIEW "public"."latest_magang";--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD CONSTRAINT "tugas_akhir_student_profile_id_student_profiles_id_fk" FOREIGN KEY ("student_profile_id") REFERENCES "public"."student_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD CONSTRAINT "tugas_akhir_examiner_id_users_id_fk" FOREIGN KEY ("examiner_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD CONSTRAINT "tugas_akhir_scored_by_id_users_id_fk" FOREIGN KEY ("scored_by_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE VIEW "public"."latest_magang" AS (select distinct on (o.profile_id) m.id as magang_id, o.profile_id as student_profile_id,
  m.supervisor_id as supervisor_id, pl.partner_id as partner_id, pl.started_on as place_since,
  first_value(pl.started_on) over (partition by pl.magang_id order by pl.started_on asc nulls first) as started_on,
  m.ended_on as ended_on, m.ended_as as ended_as,
  m.laporan_drive_id as laporan_drive_id, m.laporan_name as laporan_name, m.laporan_received_on as laporan_received_on,
  o.source_id <> o.profile_id as carried,
  -- The levels with a tugas akhir: PROGRAM_STRUCTURE (src/types.ts) and test/latest-magang.test.ts
  case when o.level in ('d3') then ta.received_on else m.laporan_received_on end as final_received_on
  -- student_profiles by name: students/schema.ts imports this file, so its table is not defined yet here
  from (
    select p.id as profile_id, p.id as source_id, p.level from student_profiles p
    union all
    select n.id, n.previous_profile_id, n.level from student_profiles n join student_profiles e on e.id = n.previous_profile_id
    -- (earlier, later) levels sharing a magangSemester: PROGRAM_STRUCTURE (src/types.ts) and test/latest-magang.test.ts
    where (e.level, n.level) in (('d2', 'd3'))
    and not exists (select 1 from "magang" own where own.student_profile_id = n.id)
  ) o
  join "magang" m on m.student_profile_id = o.source_id
  join "magang_places" pl on pl.magang_id = m.id
  left join "tugas_akhir" ta on ta.student_profile_id = o.profile_id
  order by o.profile_id, m.created_at desc, pl.started_on desc nulls last);