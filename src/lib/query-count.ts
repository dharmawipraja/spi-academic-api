import { AsyncLocalStorage } from 'node:async_hooks'

// How many SQL statements a request runs, for its access line: a list that runs one query per row shows up as a number
// that grows with the page. Counted where Drizzle sends a query (its logger), which runs in the caller's own async
// context, so concurrent requests keep their own counts. Never the SQL or its values.
const counter = new AsyncLocalStorage<{ queries: number }>()

/** Drizzle's logger: one more query for the request running now, if any */
export const queryCounter = { logQuery: (): void => void (counter.getStore() && counter.getStore()!.queries++) }

/** Runs fn and gives back its result with the number of queries it sent */
export async function countingQueries<T>(fn: () => Promise<T>): Promise<{ result: T; queries: number }> {
  const outer = counter.getStore()
  const store = { queries: 0 }
  try {
    return { result: await counter.run(store, fn), queries: store.queries }
  } finally {
    // A count inside another (a request inside a test's or a benchmark's) adds to it too
    if (outer) outer.queries += store.queries
  }
}
