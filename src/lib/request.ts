import { getConnInfo } from '@hono/node-server/conninfo'
import type { Context } from 'hono'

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
