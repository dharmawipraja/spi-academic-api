import { expect, test } from 'vitest'
import { createSlots } from '../src/lib/slots.ts'

test('createSlots runs at most max jobs at once, all of them, a failure freeing its slot', async () => {
  const run = createSlots(2)
  let now = 0
  let most = 0
  const job = (i: number) => run(async () => {
    most = Math.max(most, ++now)
    await new Promise((r) => setTimeout(r, 5))
    now--
    if (i === 3) throw new Error('boom')
    return i
  })
  const results = await Promise.allSettled([0, 1, 2, 3, 4, 5].map(job))
  expect(most).toBe(2)
  expect(results.map((r) => (r.status === 'fulfilled' ? r.value : 'failed'))).toEqual([0, 1, 2, 'failed', 4, 5])
  // Nothing left holding a slot
  expect(await run(async () => 'free')).toBe('free')
})
