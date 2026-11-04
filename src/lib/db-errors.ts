// The postgres error itself, or the one wrapped in a DrizzleQueryError's cause
export function pgError(err: unknown): { code?: string; constraint?: string } {
  const e = err as { code?: string; constraint_name?: string; cause?: { code?: string; constraint_name?: string } }
  const pg = e?.cause?.code ? e.cause : e
  return { code: pg?.code, constraint: pg?.constraint_name }
}
