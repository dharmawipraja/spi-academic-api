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

// A job that waits longer than maxWaitMs for a slot gives up instead of queueing without end (load test 2026-12-17:
// the filter counts waited until the 30 s statement timeout while the rest of the page was merely slow)
test('createSlots with maxWaitMs refuses a job whose turn does not come in time, and keeps the line moving', async () => {
  const run = createSlots(1, { maxWaitMs: 30, busy: () => new Error('busy') })
  let release = () => {}
  const held = run(() => new Promise<void>((done) => (release = done)))
  const late = run(async () => 'ran')
  await expect(late).rejects.toThrow('busy')
  release()
  await held
  // The refused job left the line: the next one runs as soon as it asks
  expect(await run(async () => 'next')).toBe('next')
})

test('createSlots with maxWaitMs runs a job whose turn comes in time', async () => {
  const run = createSlots(1, { maxWaitMs: 1000, busy: () => new Error('busy') })
  let release = () => {}
  const held = run(() => new Promise<void>((done) => (release = done)))
  const waiting = run(async () => 'ran')
  setTimeout(() => release(), 10)
  await held
  expect(await waiting).toBe('ran')
})
