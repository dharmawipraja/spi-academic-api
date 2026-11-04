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
