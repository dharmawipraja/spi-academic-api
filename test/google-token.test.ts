import { expect, test } from 'vitest'
import { googleAccessToken } from '../src/lib/google-token.ts'
import { defined } from '../src/lib/test-support.ts'

const config = { clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh' }

test('the access token is kept until a minute before it runs out, then asked for again', async () => {
  let clock = 0
  const sent: URLSearchParams[] = []
  const token = googleAccessToken(config, async (body) => {
    sent.push(body)
    return new Response(JSON.stringify({ access_token: `t${sent.length}`, expires_in: 3600 }))
  }, () => clock)
  expect(await token.get()).toBe('t1')
  clock = 3600_000 - 60_001
  expect(await token.get()).toBe('t1')
  clock = 3600_000 - 60_000
  expect(await token.get()).toBe('t2')
  expect(Object.fromEntries(defined(sent[0]))).toEqual({ client_id: 'id', client_secret: 'secret', refresh_token: 'refresh', grant_type: 'refresh_token' })
})

test('forget drops the kept token, and a refusal keeps no token', async () => {
  let n = 0
  let refuse = false
  const token = googleAccessToken(config, async () => {
    if (refuse) throw new Error('refused')
    return new Response(JSON.stringify({ access_token: `t${++n}`, expires_in: 3600 }))
  })
  expect(await token.get()).toBe('t1')
  token.forget()
  refuse = true
  await expect(token.get()).rejects.toThrow('refused')
  refuse = false
  expect(await token.get()).toBe('t2')
})
