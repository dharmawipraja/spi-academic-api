// For tests, oracles and the scripts that seed fixed demo or practice data: a value the code's own setup makes sure is
// there, such as the first of a list it built. Missing, it throws, so the run fails at that line instead of reading on as
// if nothing were wrong.
export function defined<T>(value: T | undefined, what = 'value'): T {
  if (value === undefined) throw new Error(`Expected ${what} to be defined`)
  return value
}
