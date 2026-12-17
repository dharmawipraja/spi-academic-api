/**
 * Runs at most `max` of the given jobs at once; the rest wait their turn in order. Waiting holds nothing, so a burst of
 * logins queues here instead of taking every database connection while argon2 runs (audit 2026-12-08).
 * With `maxWaitMs`, a job whose turn hasn't come by then leaves the line and fails with `busy()`, so an overloaded API
 * answers instead of queueing without end (load test 2026-12-17).
 * shortcut: per process, which is right while the API is one process (ARCHITECTURE §2); several would each allow `max`.
 */
export function createSlots(max: number, limit?: { maxWaitMs: number; busy: () => Error }) {
  let busy = 0
  const waiting: (() => void)[] = []
  return async function run<T>(job: () => Promise<T>): Promise<T> {
    // A slot freed below goes straight to the next in line, so `busy` only counts down when nobody waits
    if (busy < max) busy++
    else await turn()
    try {
      return await job()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else busy--
    }
  }

  function turn(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const go = () => {
        clearTimeout(timer)
        resolve()
      }
      waiting.push(go)
      // Leaving the line takes nothing with it: the slot this job would have had goes to the next one when it frees
      const timer = limit && setTimeout(() => {
        const at = waiting.indexOf(go)
        if (at >= 0) waiting.splice(at, 1)
        reject(limit.busy())
      }, limit.maxWaitMs)
    })
  }
}
