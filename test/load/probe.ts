// Preloaded into the API process by run.ts (node --import ./test/load/probe.ts), so src/ stays as it ships. Once a
// second it appends one JSON line to PROBE_FILE: how busy and how late the event loop was, the process's CPU (main
// thread plus libuv threads such as argon2's and zlib's), its memory, and the database pool: connections busy (of
// postgres.js's 10, which client.ts leaves at the default) and queries waiting for one, sampled every 100 ms. Without
// PROBE_FILE it does nothing.
import { appendFileSync } from 'node:fs'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'

const file = process.env.PROBE_FILE
if (file) {
  const delay = monitorEventLoopDelay({ resolution: 10 })
  delay.enable()
  let cpu = process.cpuUsage()
  let elu = performance.eventLoopUtilization()
  let at = performance.now()
  const ms = (ns: number) => Math.round(ns / 1e4) / 100
  // The app's own pool, the same module instance it imported; read once the app has loaded it
  type Stats = { connections: number; idle: number; leased: number; waiting: number }
  let pool: { stats?: Stats } | null = null
  void import('../../src/db/client.ts').then((m) => { pool = m.db.$client as unknown as { stats?: Stats } })
  let busySum = 0, busyMax = 0, waitMax = 0, ticks = 0
  setInterval(() => {
    const st = pool?.stats
    if (!st) return
    const busy = st.connections - st.idle
    busySum += busy
    busyMax = Math.max(busyMax, busy)
    waitMax = Math.max(waitMax, st.waiting)
    ticks++
  }, 100).unref()
  setInterval(() => {
    const now = performance.now()
    const used = process.cpuUsage(cpu)
    const busy = performance.eventLoopUtilization(elu)
    const mem = process.memoryUsage()
    appendFileSync(file, JSON.stringify({
      ts: Date.now(),
      // 100 = one core; above 100 means the thread pool worked alongside the main thread
      cpuPct: Math.round(((used.user + used.system) / 1000 / (now - at)) * 1000) / 10,
      elu: Math.round(busy.utilization * 1000) / 1000,
      lagP50: ms(delay.percentile(50)),
      lagP99: ms(delay.percentile(99)),
      lagMax: ms(delay.max),
      rssMb: Math.round(mem.rss / 2 ** 20),
      heapMb: Math.round(mem.heapUsed / 2 ** 20),
      externalMb: Math.round((mem.external + mem.arrayBuffers) / 2 ** 20),
      ...(ticks ? { poolBusyAvg: Math.round((busySum / ticks) * 10) / 10, poolBusyMax: busyMax, poolWaitingMax: waitMax } : {}),
    }) + '\n')
    busySum = busyMax = waitMax = ticks = 0
    delay.reset()
    cpu = process.cpuUsage()
    elu = performance.eventLoopUtilization()
    at = now
  }, 1000).unref()
}
