// For tests and oracles only: a value the test's own setup makes sure is there, such as the first of a list it built.
// Missing, it throws, so the test fails at that line instead of reading on as if nothing were wrong.
export function defined<T>(value: T | undefined, what = 'value'): T {
  if (value === undefined) throw new Error(`Expected ${what} to be defined`)
  return value
}
