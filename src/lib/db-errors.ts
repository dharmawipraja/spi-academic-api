// The postgres error itself, or the one wrapped in a DrizzleQueryError's cause
export function pgError(err: unknown): { code?: string; constraint?: string } {
  const e = err as { code?: string; constraint_name?: string; cause?: { code?: string; constraint_name?: string } }
  const pg = e?.cause?.code ? e.cause : e
  // From Postgres 18 a delete blocked by an ON DELETE RESTRICT key is 23001 (restrict_violation), not 23503.
  // Both mean "still referenced", so callers check 23503 only.
  const code = pg?.code === '23001' ? '23503' : pg?.code
  return { code, constraint: pg?.constraint_name }
}
