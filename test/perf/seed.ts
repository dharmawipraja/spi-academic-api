// Builds academic_perf_base, the frozen data the performance runs start from, and clones it into academic_perf.
//   node test/perf/seed.ts build   (re)make the template: about 5 minutes
//   node test/perf/seed.ts clone   academic_perf, fresh from the template, before each run
// Volumes: seed:demo at 10 times its students (5 years of intakes: 1,370 students, 257 In house and 213 in Training),
// seed:kelas's classes for this semester, then 7 closed semesters before it made from the same classes and students,
// with meetings, absensi and nilai, and 3 years of audit rows.
import postgres from 'postgres'
import { BASE, RUN, assertPerfDatabase, ownerUrl, runOn } from './env.ts'

// The seed's today: mid-semester, so this semester has held meetings and ones to come
export const SEED_NOW = new Date('2026-12-01T02:00:00Z')
const SCALE = 10
const PAST_TERMS = 7
const AUDIT_ROWS = 150_000

const maintenance = () => postgres(ownerUrl('postgres'), { onnotice: () => {} })

async function recreate(name: string, template?: string, settings: string[] = []) {
  assertPerfDatabase(name)
  const admin = maintenance()
  try {
    await admin.unsafe(`drop database if exists ${name} with (force)`)
    await admin.unsafe(`create database ${name}${template ? ` template ${template}` : ''}`)
    // Only for an experiment (PERF_DB_SET=jit=off): what a database setting changes, without changing the code
    for (const s of settings) {
      if (!/^[a-z_]+=[a-z0-9_]+$/.test(s)) throw new Error(`Not a setting: ${s}`)
      const [k, v] = s.split('=')
      await admin.unsafe(`alter database ${name} set ${k} = ${v}`)
    }
  } finally {
    await admin.end()
  }
}

async function build() {
  await recreate(BASE)
  // Schema, app role and reference data, then the demo students and classes through the app's own code, on BASE
  runOn(BASE, 'test/perf/seed.ts', ['fill'])
  const sql = postgres(ownerUrl(BASE), { onnotice: () => {} })
  try {
    await history(sql)
    await sql`vacuum analyze`
    const counts = await sql`select relname, n_live_tup::int as rows from pg_stat_user_tables where n_live_tup > 0 order by n_live_tup desc limit 15`
    for (const c of counts) console.log(`${String(c.rows).padStart(8)}  ${c.relname}`)
  } finally {
    await sql.end()
  }
}

// In the child, with DATABASE_URL and DATABASE_OWNER_URL on BASE: the app's modules read them at import
async function fill() {
  const { drizzle } = await import('drizzle-orm/postgres-js')
  const { migrate } = await import('drizzle-orm/postgres-js/migrator')
  const schema = await import('../../src/db/schema.ts')
  const { setupAppRole } = await import('../../src/db/roles.ts')
  const { seedReferenceData } = await import('../../src/db/seed.ts')
  const { db } = await import('../../src/db/client.ts')
  const { seedDemo } = await import('../../src/scripts/seed-demo.ts')
  const { seedClasses } = await import('../../src/scripts/seed-classes.ts')
  const client = postgres(process.env.DATABASE_OWNER_URL!, { onnotice: () => {} })
  const owner = drizzle(client, { schema, casing: 'snake_case' })
  try {
    const [here] = await client`select current_database() as name`
    assertPerfDatabase(String(here?.name))
    await migrate(owner, { migrationsFolder: './drizzle' })
    await setupAppRole(owner, process.env.DATABASE_URL!)
    await seedReferenceData(owner)
    const demo = await seedDemo(db, { now: SEED_NOW, scale: SCALE, studentPassword: 'perf-password-1' })
    const kelas = await seedClasses({ now: SEED_NOW })
    console.log(`${demo.created} students; ${kelas.term}: ${kelas.classes} classes, ${kelas.courses} courses`)
  } finally {
    await client.end()
    await db.$client.end()
  }
}

// Absensi and nilai for this semester's held meetings, then 7 closed semesters before it, each a copy of this
// semester's classes and students with 16 meetings, every student's absensi and their nilai. The copies are made at
// table level: sized like a semester's real load, not a replay of who studied what when.
async function history(sql: postgres.Sql) {
  const now = SEED_NOW.toISOString()
  await sql.begin(async (tx) => {
    await tx`select setseed(0.2026)`
    const [current] = await tx`select id, academic_year, kind from terms where is_active`
    if (!current) throw new Error('No active term after seed:kelas')
    // This semester so far: absensi for every meeting held before the seed's today
    await tx`
      insert into meeting_attendance (meeting_id, student_profile_id, status)
      select m.id, e.student_profile_id, (array['hadir','hadir','hadir','hadir','hadir','hadir','hadir','izin','sakit','alpa'])[1 + floor(random() * 10)]::attendance_status
      from class_meetings m join enrollments e on e.offering_id = m.offering_id and e.left_at is null
      where m.date < ${now}::date and m.cancelled_reason is null
      on conflict do nothing`
    let year = Number(current.academic_year)
    let kind = String(current.kind)
    for (let k = 1; k <= PAST_TERMS; k++) {
      if (kind === 'ganjil') { kind = 'genap'; year -= 1 } else kind = 'ganjil'
      const starts = kind === 'ganjil' ? `${year}-09-01` : `${year + 1}-02-01`
      const ends = kind === 'ganjil' ? `${year + 1}-01-31` : `${year + 1}-07-31`
      const [term] = await tx`
        insert into terms (academic_year, kind, starts_on, ends_on, started_at, closed_at)
        values (${year}, ${kind}::term_kind, ${starts}, ${ends}, ${starts}::timestamptz, ${ends}::timestamptz)
        returning id`
      if (!term) throw new Error('No term inserted')
      await tx`drop table if exists copied`
      await tx`
        create temp table copied as
        select o.id as old_id, gen_random_uuid() as new_id from class_offerings o where o.term_id = ${current.id} and o.cancelled_at is null`
      await tx`
        insert into class_offerings (id, term_id, cohort_id, course_id, semester, sks, weight_kehadiran, weight_tugas, weight_sikap, weight_praktik, weight_ujian)
        select c.new_id, ${term.id}, o.cohort_id, o.course_id, o.semester, o.sks, o.weight_kehadiran, o.weight_tugas, o.weight_sikap, o.weight_praktik, o.weight_ujian
        from class_offerings o join copied c on c.old_id = o.id`
      await tx`insert into offering_lecturers (offering_id, user_id) select c.new_id, l.user_id from offering_lecturers l join copied c on c.old_id = l.offering_id`
      await tx`
        insert into offering_slots (offering_id, day, starts_at, ends_at, room_id)
        select c.new_id, s.day, s.starts_at, s.ends_at, s.room_id from offering_slots s join copied c on c.old_id = s.offering_id`
      await tx`
        insert into enrollments (student_profile_id, offering_id, term_id, course_id, source, score_kehadiran, score_tugas, score_sikap, score_praktik, score_ujian, scored_at)
        select e.student_profile_id, c.new_id, ${term.id}, e.course_id, e.source,
          round((60 + random() * 40)::numeric, 2), round((60 + random() * 40)::numeric, 2), round((60 + random() * 40)::numeric, 2),
          round((60 + random() * 40)::numeric, 2), round((55 + random() * 45)::numeric, 2), ${ends}::timestamptz
        from enrollments e join copied c on c.old_id = e.offering_id where e.left_at is null`
      // 16 weekly meetings on the class's first slot day
      await tx`
        insert into class_meetings (offering_id, original_date, original_starts_at, date, starts_at, ends_at, room_id)
        select c.new_id, d, coalesce(s.starts_at, '08:00'), d, coalesce(s.starts_at, '08:00'), coalesce(s.ends_at, '10:00'), s.room_id
        from copied c
        left join lateral (select * from offering_slots where offering_id = c.new_id order by day, starts_at limit 1) s on true
        cross join lateral generate_series(0, 15) w
        cross join lateral (select ${starts}::date + (w * 7 + coalesce(s.day, 1) - 1) as d) dd`
      await tx`
        insert into meeting_lecturers (meeting_id, user_id)
        select m.id, l.user_id from class_meetings m join copied c on c.new_id = m.offering_id join offering_lecturers l on l.offering_id = m.offering_id`
      await tx`
        insert into meeting_attendance (meeting_id, student_profile_id, status)
        select m.id, e.student_profile_id, (array['hadir','hadir','hadir','hadir','hadir','hadir','hadir','izin','sakit','alpa'])[1 + floor(random() * 10)]::attendance_status
        from class_meetings m join copied c on c.new_id = m.offering_id join enrollments e on e.offering_id = m.offering_id`
    }
    // 20 Lulus entries get the closed semesters' classes of an In house entry of their jurusan and program, nilai included,
    // so the transkrip and sertifikat have a whole record to print
    await tx`
      with lulus as (
        select p.id, p.jurusan_id, p.level, row_number() over (order by p.id) as n from student_profiles p
        join current_periods cp on cp.student_profile_id = p.id where cp.status = 'lulus'),
      donor as (
        select distinct on (p.jurusan_id, p.level) p.id, p.jurusan_id, p.level from student_profiles p
        join current_periods cp on cp.student_profile_id = p.id join enrollments e on e.student_profile_id = p.id
        where cp.status = 'in_house' group by p.id order by p.jurusan_id, p.level, count(*) desc, p.id),
      pairs as (
        select l.id as lulus_id, d.id as donor_id from lulus l join donor d on d.jurusan_id = l.jurusan_id and d.level = l.level
        order by l.n limit 20)
      insert into enrollments (student_profile_id, offering_id, term_id, course_id, source, score_kehadiran, score_tugas, score_sikap, score_praktik, score_ujian, scored_at)
      select pairs.lulus_id, e.offering_id, e.term_id, e.course_id, e.source, e.score_kehadiran, e.score_tugas, e.score_sikap, e.score_praktik, e.score_ujian, e.scored_at
      from pairs join enrollments e on e.student_profile_id = pairs.donor_id join terms t on t.id = e.term_id
      where not t.is_active and e.left_at is null`
    // and nilai sebelum sistem for each kurikulum course their classes didn't cover, as a record from before the system is
    // completed, so the transkrip is whole
    await tx`
      with took as (select distinct e.student_profile_id from enrollments e join current_periods cp on cp.student_profile_id = e.student_profile_id where cp.status = 'lulus')
      insert into prior_course_grades (student_profile_id, course_id, semester, sks, score)
      select p.id, pc.course_id, k.semester, coalesce(c.sks, 2), 80
      from took join student_profiles p on p.id = took.student_profile_id
      join curriculum_packages k on k.jurusan_id = p.jurusan_id and k.level = p.level
      join curriculum_package_courses pc on pc.package_id = k.id join courses c on c.id = pc.course_id
      where not exists (select 1 from enrollments e where e.student_profile_id = p.id and e.course_id = pc.course_id)
      on conflict do nothing`
    // Three years of audit rows, as staff work leaves them: actions and actors from the real ones the seed wrote
    await tx`
      with actors as (select array_agg(id) as ids from users)
      insert into audit_logs (actor_id, action, entity_type, entity_id, after, ip, created_at)
      select actors.ids[1 + floor(random() * cardinality(actors.ids))::int],
        (array['student.updated','student.created','class_meeting.attendance_saved','enrollment.nilai_saved','magang.started','student.status_changed','user.login'])[1 + floor(random() * 7)],
        'student', gen_random_uuid()::text, jsonb_build_object('field', jsonb_build_object('before', 'a', 'after', 'b')), '10.0.0.1',
        ${now}::timestamptz - (random() * interval '1095 days')
      from generate_series(1, ${AUDIT_ROWS}) g, actors`
  })
}

const mode = process.argv[2]
if (mode === 'build') await build()
else if (mode === 'fill') await fill()
else if (mode === 'clone') await recreate(RUN, BASE, process.argv.slice(3))
else throw new Error('node test/perf/seed.ts build | clone')
