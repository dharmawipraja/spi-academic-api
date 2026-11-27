import { asc, count, eq } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { pgError } from '../../lib/db-errors.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { offeringSlots } from '../offerings/schema.ts'
import { rooms } from './schema.ts'

export const Room = z.object({ id: z.string(), name: z.string() }).openapi('Room')
export type Room = z.infer<typeof Room>

const notFound = () => new AppError(404, 'ROOM_NOT_FOUND', 'Ruang tidak ditemukan')
const nameTaken = () => new AppError(409, 'ROOM_NAME_TAKEN', 'Nama ruang ini sudah ada')
const inUse = () => new AppError(409, 'ROOM_IN_USE', 'Ruang ini masih dipakai jadwal kelas kuliah, jadi tidak bisa dihapus')

const view = (r: typeof rooms.$inferSelect): Room => ({ id: r.id, name: r.name })
// The unique index on lower(name) catches a race past nothing (there is no pre-check); the foreign key guards deletes
const mapPgError = (err: unknown): unknown => {
  const { code } = pgError(err)
  return code === '23505' ? nameTaken() : code === '23503' ? inUse() : err
}

export async function listRooms(q: { page: number; pageSize: number }) {
  const [{ total }] = await db.select({ total: count() }).from(rooms)
  const rows = await db.select().from(rooms).orderBy(asc(rooms.name)).limit(q.pageSize).offset((q.page - 1) * q.pageSize)
  return { items: rows.map(view), page: q.page, pageSize: q.pageSize, total }
}

export async function createRoom(input: { name: string }, actor: Actor): Promise<Room> {
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx.insert(rooms).values(input).returning()
      await recordAudit({ actorId: actor.id, action: 'room.created', entityType: 'room', entityId: row.id, after: input, ip: actor.ip }, tx)
      return view(row)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

// A rename reaches every jadwal that uses the room, whose copy of the name the class views read
export async function updateRoom(id: string, input: { name: string }, actor: Actor): Promise<Room> {
  try {
    return await db.transaction(async (tx) => {
      const [current] = await tx.select().from(rooms).where(eq(rooms.id, id)).for('update')
      if (!current) throw notFound()
      if (current.name === input.name) return view(current)
      const [row] = await tx.update(rooms).set({ name: input.name, updatedAt: new Date() }).where(eq(rooms.id, id)).returning()
      await tx.update(offeringSlots).set({ room: input.name }).where(eq(offeringSlots.roomId, id))
      await recordAudit({ actorId: actor.id, action: 'room.updated', entityType: 'room', entityId: id, before: { name: current.name }, after: input, ip: actor.ip }, tx)
      return view(row)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

export async function deleteRoom(id: string, actor: Actor): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const [row] = await tx.delete(rooms).where(eq(rooms.id, id)).returning()
      if (!row) throw notFound()
      await recordAudit({ actorId: actor.id, action: 'room.deleted', entityType: 'room', entityId: id, before: view(row), ip: actor.ip }, tx)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}
