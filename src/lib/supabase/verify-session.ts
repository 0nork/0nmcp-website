import { createServerClient as rawCreateServerClient } from '@supabase/ssr'
import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * THE ONLY WAY A SERVER SUPABASE CLIENT IS MADE IN THIS APP (2026-12-12).
 *
 * `auth.getSession()` on the server returns whatever the auth cookie SAYS — the
 * library reads it from storage and does not check the signature or the user
 * (its own docs: "the user object returned by this function must not be
 * trusted"). Measured 2026-12-12: a hand-made cookie naming a user id that does
 * not exist was accepted as signed in. The cookie's `user` field is separate
 * from its token, so even a real token from a free account could carry anyone
 * else's id or email.
 *
 * So every server client made here verifies on read: `getSession()` sends the
 * access token to the auth server (`getUser(token)`), which checks the
 * signature and that the account exists, and the session handed back carries
 * the user THE SERVER returned — never the cookie's copy. Anything that fails
 * verification (forged, expired beyond refresh, network error) is no session:
 * fail closed. One verification per token per client, so routes that call
 * getSession() several times pay for one round trip.
 *
 * Never import `createServerClient` from '@supabase/ssr' anywhere else —
 * scripts/check-route-auth.mjs fails the deploy if a file does.
 */

const VERIFIED = Symbol.for('0n.verifiedSessions')

type AnyClient = SupabaseClient<any, any, any>

export function verifySessions<T extends AnyClient>(client: T): T {
  const auth = client.auth as any
  if (!auth || auth[VERIFIED]) return client
  const readStoredSession = auth.getSession.bind(auth)
  let verifiedFor: string | null = null
  let verification: Promise<{ data: { user: any }; error: any }> | null = null

  auth.getSession = async () => {
    const stored = await readStoredSession()
    const session = stored?.data?.session
    if (!session?.access_token) return { data: { session: null }, error: stored?.error ?? null }
    if (!verification || verifiedFor !== session.access_token) {
      verifiedFor = session.access_token
      verification = auth.getUser(session.access_token)
    }
    let result: { data: { user: any }; error: any }
    try {
      result = await verification!
    } catch (error) {
      return { data: { session: null }, error }
    }
    if (result?.error || !result?.data?.user) return { data: { session: null }, error: null }
    return { data: { session: { ...session, user: result.data.user } }, error: null }
  }
  auth[VERIFIED] = true
  return client
}

/** Drop-in for '@supabase/ssr' createServerClient, with verified sessions. */
export const createServerClient = ((...args: unknown[]) =>
  verifySessions((rawCreateServerClient as (...a: unknown[]) => AnyClient)(...args))) as typeof rawCreateServerClient
