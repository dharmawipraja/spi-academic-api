import { z } from '@hono/zod-openapi'
import { desc, eq } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { Address, EmergencyName, EmergencyPhone, EmergencyRelation, Phone } from '../../lib/fields.ts'
import { IsoDay } from '../../lib/openapi.ts'
import type { Actor } from '../../types.ts'
import { LEVELS } from '../../types.ts'
import { genderEnum, studentProfiles, students } from './schema.ts'
import { getStudent } from './summary.ts'
import { updateStudent } from './update.ts'
import type { StudentSummary } from './summary.ts'

// Data diri (SAK-10): a student keeps their own No HP, Alamat and kontak darurat; the rest is Bagian Akademik's (SAK-9).
// Saved through the staff edit (updateStudent), so the checks, the version check and the audit log are the same.

export const MyDataDiri = z.object({
  // Bagian Akademik's: shown for reference
  name: z.string(), nim: z.string(), nik: z.string().nullable(), gender: z.enum(genderEnum.enumValues),
  birthPlace: z.string().nullable(), birthDate: IsoDay.nullable(), email: z.string().nullable(),
  jurusan: z.object({ code: z.string(), name: z.string() }), level: z.enum(LEVELS), kelas: z.string().nullable(),
  // The student's own
  phone: z.string().nullable(), address: z.string().nullable(),
  emergencyName: z.string().nullable(), emergencyRelation: z.string().nullable(), emergencyPhone: z.string().nullable(),
  // Sent back with a save: a staff change made since is not overwritten (STUDENT_CHANGED)
  version: z.string(),
}).openapi('MyDataDiri')
export type MyDataDiri = z.infer<typeof MyDataDiri>

// Only these; anything else (nama, NIM, email, ...) is refused, as the body is strict. No HP is required, as on the staff form.
export const MyDataDiriBody = z.object({
  phone: Phone.optional(),
  // null is no Alamat, as on the staff edit (SAK-90)
  address: Address.nullable().optional(),
  emergencyName: EmergencyName.optional(),
  emergencyRelation: EmergencyRelation.optional(),
  emergencyPhone: EmergencyPhone.optional(),
  // Required: the student's page always has it, and without it a staff change made since would be overwritten
  version: z.string().regex(/^\d{1,15}$/),
}).strict().openapi('MyDataDiriBody')
export type MyDataDiriBody = z.infer<typeof MyDataDiriBody>

// The student's newest program entry (none continues from it); the fields saved here are the person's, shared by all entries
async function newestEntry(userId: string): Promise<string> {
  const entries = await db.select({ id: studentProfiles.id, previous: studentProfiles.previousProfileId })
    .from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).where(eq(students.userId, userId)).orderBy(desc(studentProfiles.createdAt))
  const latest = entries.find((e) => !entries.some((x) => x.previous === e.id)) ?? entries[0]
  if (!latest) throw new AppError(404, 'STUDENT_NOT_FOUND', 'Data mahasiswa tidak ditemukan')
  return latest.id
}

const view = (s: StudentSummary): MyDataDiri => ({
  name: s.name, nim: s.nim, nik: s.nik, gender: s.gender, birthPlace: s.birthPlace, birthDate: s.birthDate, email: s.email,
  jurusan: { code: s.jurusan.code, name: s.jurusan.name }, level: s.level,
  // Lulus ends the membership: the kelas they graduated from, as staff see it (SAK-87)
  kelas: s.cohort?.name ?? (s.leftCohort ? `${s.leftCohort.name} (sampai Lulus)` : null),
  phone: s.phone, address: s.address, emergencyName: s.emergencyName, emergencyRelation: s.emergencyRelation, emergencyPhone: s.emergencyPhone,
  version: s.version ?? '0',
})

/** The signed-in student's data diri. Scoped by userId only. */
export const myDataDiri = async (userId: string): Promise<MyDataDiri> => view(await getStudent(await newestEntry(userId)))

/** Saves the signed-in student's own fields (the rest can't be sent); audit-logged as the student */
export async function saveMyDataDiri(userId: string, actor: Actor, body: MyDataDiriBody): Promise<MyDataDiri> {
  const id = await newestEntry(userId)
  await updateStudent(id, body, actor, { self: true })
  return view(await getStudent(id))
}
