/**
 * Counts attempts per key (an IP address) in fixed windows, in this process's memory.
 * shortcut: per process and reset by a restart; move the counts to Postgres if the API ever runs as more than one process.
 */
export function createAttemptLimiter({ max, windowMs }: { max: number; windowMs: number }) {
  const windows = new Map<string, { used: number; resetAt: number }>()
  return {
    /** Uses up one attempt, or returns false when none are left. Synchronous, so parallel requests can't share the last one. */
    take(key: string, now = Date.now()): boolean {
      let w = windows.get(key)
      if (!w || w.resetAt <= now) {
        if (windows.size >= 10_000) for (const [k, v] of windows) if (v.resetAt <= now) windows.delete(k)
        w = { used: 0, resetAt: now + windowMs }
        windows.set(key, w)
      }
      if (w.used >= max) return false
      w.used++
      return true
    },
    /** Gives an attempt back once it turns out not to count. */
    refund(key: string): void {
      const w = windows.get(key)
      if (w && w.used > 0) w.used--
    },
  }
}
