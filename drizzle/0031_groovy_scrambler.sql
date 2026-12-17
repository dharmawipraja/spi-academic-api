-- Replaced in place, not dropped: the same columns in the same order, so the previous release reads it unchanged, and only
-- started_on is worked out another way (the first place's day by a subquery instead of a window)
CREATE OR REPLACE VIEW "public"."latest_magang" AS (select distinct on (o.profile_id) m.id as magang_id, o.profile_id as student_profile_id,
  m.supervisor_id as supervisor_id, pl.partner_id as partner_id, pl.started_on as place_since,
  -- A subquery, not a window over the places: a window keeps a lookup by student_profile_id from reaching inside the
  -- view, so each lookup worked out every student's row first
  (select f.started_on from "magang_places" f where f.magang_id = m.id order by f.started_on asc nulls first limit 1) as started_on,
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