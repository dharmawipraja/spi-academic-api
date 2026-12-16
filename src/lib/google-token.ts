export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'

/**
 * A Google access token from a refresh token, kept until a minute before it runs out, so it never expires between this
 * check and Google receiving the request. `post` sends the refresh request to GOOGLE_TOKEN_URL and returns the response
 * only when it is ok: Gmail and Drive each log and report a refusal their own way.
 */
export function googleAccessToken(
  config: { clientId: string; clientSecret: string; refreshToken: string },
  post: (body: URLSearchParams) => Promise<Response>,
  now: () => number = Date.now,
) {
  let token: { value: string; expiresAt: number } | null = null
  return {
    async get(): Promise<string> {
      if (token && token.expiresAt - 60_000 > now()) return token.value
      const body = new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, refresh_token: config.refreshToken, grant_type: 'refresh_token' })
      const t = (await (await post(body)).json()) as { access_token: string; expires_in: number }
      token = { value: t.access_token, expiresAt: now() + t.expires_in * 1000 }
      return token.value
    },
    /** Drops the kept token, so the next get() asks Google again */
    forget(): void {
      token = null
    },
  }
}
