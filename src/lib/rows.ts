// The first row of a statement that always returns one: an insert or update with returning, a count, a select of a row
// the same transaction already holds. Missing, it throws, so the transaction rolls back and the request gets a 500,
// instead of reading on as if nothing were wrong.
export function firstRow<T>(rows: readonly T[], what = 'row'): T {
  const [row] = rows
  if (row === undefined) throw new Error(`Expected a ${what}, got none`)
  return row
}
