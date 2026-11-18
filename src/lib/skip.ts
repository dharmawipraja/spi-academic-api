import { z } from '@hono/zod-openapi'

// A student a bulk action reached and left as they were: the code says why, the message says it to staff with what to
// do next. One per program entry (`id`), so the screen can keep exactly the skipped ones ticked.
export const Skip = z.object({ id: z.string(), nim: z.string(), name: z.string(), reason: z.string(), message: z.string() }).openapi('Skip')
export type Skip = z.infer<typeof Skip>
