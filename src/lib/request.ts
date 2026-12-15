import { timingSafeEqual } from 'node:crypto'
import { getConnInfo } from '@hono/node-server/conninfo'
import type { Context } from 'hono'
import { env } from '../env.ts'
import type { Actor, AppEnv } from '../types.ts'

// The web container's Caddy sends PROXY_SECRET with every /api request. Another container on Coolify's network that
// calls the API directly doesn't know it, so its X-Forwarded-For is ignored. Unset (dev, tests): the header is trusted.
const fromProxy = (c: Context): boolean => {
  if (!env.PROXY_SECRET) return true
  const sent = Buffer.from(c.req.header('x-proxy-secret') ?? '')
  const want = Buffer.from(env.PROXY_SECRET)
  return sent.length === want.length && timingSafeEqual(sent, want)
}

// X-Forwarded-For as Caddy set it; otherwise the socket address (null when there's no socket, as in app.request() tests)
export function clientIp(c: Context): string | null {
  const forwarded = fromProxy(c) ? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() : undefined
  if (forwarded) return forwarded
  try {
    return getConnInfo(c).remote.address ?? null
  } catch {
    return null
  }
}

export const actorOf = (c: Context<AppEnv>): Actor => ({ id: c.get('user').id, ip: clientIp(c) })

/**
 * What a per-address limit counts: an IPv4 address, or an IPv6 address's /64, because one IPv6 customer
 * holds a whole /64 and could use a new address for every guess. Caddy sends addresses in canonical form.
 */
export function networkOf(ip: string): string {
  // Without its zone (fe80::1%eth0)
  const addr = ip.replace(/%.*/, '').toLowerCase()
  if (!addr.includes(':')) return addr
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(addr)
  if (mapped?.[1]) return mapped[1]
  const [head, tail] = addr.split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`
}
