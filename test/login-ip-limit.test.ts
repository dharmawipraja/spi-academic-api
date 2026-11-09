import { expect, test } from 'vitest'
import { Hono } from 'hono'
import type { OpenAPIHono } from '@hono/zod-openapi'
import { createApp } from '../src/app.ts'
import { env } from '../src/env.ts'
import { createAttemptLimiter } from '../src/lib/attempt-limiter.ts'
import { clientIp, networkOf } from '../src/lib/request.ts'
import { LOGIN_IP_LIMIT, loginIpLimiter } from '../src/modules/auth/service.ts'
import type { AppEnv } from '../src/types.ts'
import { createUser } from './helpers.ts'

// The limiter lives for the whole file, so every test gets addresses of its own
let n = 0
const freshIp = () => `10.99.${Math.floor(++n / 250)}.${n % 250}`

const loginFrom = (app: OpenAPIHono<AppEnv>, ip: string, identifier: string, password: string) =>
  Promise.resolve(
    app.request('/api/auth/login', {
      method: 'POST',
      headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
      body: JSON.stringify({ identifier, password }),
    }),
  )

// Uses up all but `leave` of an address's attempts without running real logins
const spend = (ip: string, leave = 0) => {
  for (let i = 0; i < LOGIN_IP_LIMIT - leave; i++) loginIpLimiter.take(ip)
}

test('an address that used up its attempts is turned away, even with the right password', async () => {
  const app = createApp()
  const user = await createUser()
  const ip = freshIp()
  spend(ip)
  const res = await loginFrom(app, ip, user.email, user.password)
  expect(res.status).toBe(429)
  expect((await res.json()).error.code).toBe('TOO_MANY_ATTEMPTS')
  // Another network isn't affected
  expect((await loginFrom(app, freshIp(), user.email, user.password)).status).toBe(200)
})

test('a wrong password uses up an attempt, a right one gives it back', async () => {
  const app = createApp()
  const user = await createUser()

  const wrong = freshIp()
  spend(wrong, 1)
  expect((await loginFrom(app, wrong, user.email, 'salah-sandi')).status).toBe(401)
  expect(loginIpLimiter.take(wrong)).toBe(false)

  const right = freshIp()
  spend(right, 1)
  expect((await loginFrom(app, right, user.email, user.password)).status).toBe(200)
  expect(loginIpLimiter.take(right)).toBe(true)
})

test('parallel guesses from one address cannot get past the limit', async () => {
  const app = createApp()
  const ip = freshIp()
  spend(ip, 2)
  const targets = await Promise.all([1, 2, 3, 4, 5].map(() => createUser()))
  const codes = await Promise.all(targets.map((u) => loginFrom(app, ip, u.email, 'salah-sandi').then((r) => r.status)))
  expect(codes.sort()).toEqual([401, 401, 429, 429, 429])
})

test('the limit starts over when its window ends', () => {
  const limiter = createAttemptLimiter({ max: 2, windowMs: 1000 })
  expect([limiter.take('a', 0), limiter.take('a', 10), limiter.take('a', 20)]).toEqual([true, true, false])
  expect(limiter.take('b', 20)).toBe(true)
  expect(limiter.take('a', 1000)).toBe(true)
})

test('a full limiter drops its oldest window instead of growing', () => {
  const limiter = createAttemptLimiter({ max: 1, windowMs: 1000, maxKeys: 2 })
  limiter.take('a', 0)
  limiter.take('b', 1)
  limiter.take('c', 2) // full, so the oldest ('a') goes
  expect(limiter.take('a', 3)).toBe(true)
  expect(limiter.take('c', 3)).toBe(false)
})

test('IPv6 addresses count per /64, since one customer holds a whole /64', () => {
  expect(networkOf('2001:db8:1:2:aaaa::1')).toBe(networkOf('2001:0db8:0001:0002:ffff:ffff:ffff:ffff'))
  expect(networkOf('2001:db8:1:3::1')).not.toBe(networkOf('2001:db8:1:2::1'))
  expect(networkOf('2001:db8::')).toBe('2001:db8:0:0::/64')
  expect(networkOf('::ffff:10.1.2.3')).toBe('10.1.2.3')
  expect(networkOf('10.1.2.3')).toBe('10.1.2.3')
})

test('another address in the same IPv6 /64 shares the limit', async () => {
  const app = createApp()
  const user = await createUser()
  for (let i = 0; i < LOGIN_IP_LIMIT; i++) loginIpLimiter.take(networkOf('2001:db8:aa:bb::1'))
  expect((await loginFrom(app, '2001:db8:aa:bb:1234::99', user.email, user.password)).status).toBe(429)
  expect((await loginFrom(app, '2001:db8:aa:bc::1', user.email, user.password)).status).toBe(200)
})

test('with PROXY_SECRET set, only a request carrying it may set the client address', async () => {
  const secret = 's'.repeat(32)
  const app = new Hono().get('/', (c) => c.text(String(clientIp(c))))
  const ipOf = async (headers: Record<string, string>) => (await app.request('/', { headers })).text()
  env.PROXY_SECRET = secret
  try {
    expect(await ipOf({ 'X-Forwarded-For': '6.6.6.6', 'X-Proxy-Secret': secret })).toBe('6.6.6.6')
    // Another container calling the API directly: its header is ignored, and the socket address (none here) counts
    expect(await ipOf({ 'X-Forwarded-For': '6.6.6.6' })).toBe('null')
    expect(await ipOf({ 'X-Forwarded-For': '6.6.6.6', 'X-Proxy-Secret': 'x'.repeat(32) })).toBe('null')
  } finally {
    env.PROXY_SECRET = undefined
  }
})
