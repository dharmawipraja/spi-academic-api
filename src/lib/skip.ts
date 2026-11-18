import { z } from '@hono/zod-openapi'

// A student a bulk action reached and left as they were: the code says why, the message says it to staff with what to
// do next. `id` is the id the screen sent (a program entry's; a wisuda record's for the wisuda actions), so the screen can
// keep exactly the skipped ones ticked.
export const Skip = z.object({ id: z.string(), nim: z.string(), name: z.string(), reason: z.string(), message: z.string() }).openapi('Skip')
export type Skip = z.infer<typeof Skip>

// The student a skip is about: the id the screen sent, and who it is
export type Named = { id: string; nim: string; name: string }
export const skipOf = (r: Named, reason: string, message: string): Skip => ({ id: r.id, nim: r.nim, name: r.name, reason, message })
