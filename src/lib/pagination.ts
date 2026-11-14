import { z } from '@hono/zod-openapi'

export const PaginationQuery = z.object({
  // Bounded so the offset can never overflow the database's integer
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
})

// One option of a list filter and how many rows it matches; label only where the value is an id
export const FacetCount = z.object({ value: z.string(), count: z.number().int(), label: z.string().optional() }).openapi('FacetCount')

export const pageSchema = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), page: z.number().int(), pageSize: z.number().int(), total: z.number().int() })
