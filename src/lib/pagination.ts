import { z } from '@hono/zod-openapi'
import { sql } from 'drizzle-orm'
import type { SQLWrapper } from 'drizzle-orm'

export const PaginationQuery = z.object({
  // Bounded so the offset can never overflow the database's integer
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
})

// A list's sort, from a click on a column header: one of `keys` and a direction. Without `sort` the list keeps its own order.
export const sortQuery = <const T extends readonly [string, ...string[]]>(keys: T) => ({ sort: z.enum(keys).optional(), dir: z.enum(['asc', 'desc']).optional() })

/** The sorted column's order terms (nulls last), to go before the list's own order, which breaks ties and ends in a unique column. */
export const sortedFirst = (columns: SQLWrapper | SQLWrapper[] | undefined, dir: 'asc' | 'desc' = 'asc') =>
  (columns === undefined ? [] : Array.isArray(columns) ? columns : [columns]).map((c) => (dir === 'desc' ? sql`${c} desc nulls last` : sql`${c} asc nulls last`))

// One option of a list filter and how many rows it matches; label only where the value is an id
export const FacetCount = z.object({ value: z.string(), count: z.number().int(), label: z.string().optional() }).openapi('FacetCount')

export const pageSchema = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), page: z.number().int(), pageSize: z.number().int(), total: z.number().int() })
