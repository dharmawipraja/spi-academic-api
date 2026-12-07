/**
 * Runs at most `max` of the given jobs at once; the rest wait their turn in order. Waiting holds nothing, so a burst of
 * logins queues here instead of taking every database connection while argon2 runs (audit 2026-12-08).
 * shortcut: per process, which is right while the API is one process (ARCHITECTURE §2); several would each allow `max`.
 */
export function createSlots(max: number) {
  let busy = 0
  const waiting: (() => void)[] = []
  return async function run<T>(job: () => Promise<T>): Promise<T> {
    // A slot freed below goes straight to the next in line, so `busy` only counts down when nobody waits
    if (busy < max) busy++
    else await new Promise<void>((turn) => waiting.push(turn))
    try {
      return await job()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else busy--
    }
  }
}
