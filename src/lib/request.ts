import { getConnInfo } from '@hono/node-server/conninfo'
import type { Context } from 'hono'
import type { Actor, AppEnv } from '../types.ts'

// X-Forwarded-For is set by Caddy; otherwise the socket address (null when there's no socket, as in app.request() tests)
export function clientIp(c: Context): string | null {
  const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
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
  const addr = ip.split('%')[0].toLowerCase()
  if (!addr.includes(':')) return addr
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(addr)
  if (mapped) return mapped[1]
  const [head, tail] = addr.split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`
}
