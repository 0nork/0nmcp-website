/**
 * Who may call a route, checked in one place (2026-12-13).
 *
 * Every helper here fails closed: a missing env value, an unreachable auth
 * server or an unreadable profile means "no". Identity always comes from the
 * auth server (verify-session.ts), never from a header, a cookie's JSON, a
 * request body or a query string.
 *
 *   const denied = await requireAdmin();           if (denied) return denied
 *   const { user, denied } = await requireUser();  if (denied) return denied
 *   if (!cronAuthorized(req)) return 401
 *   if (!(await rateLimit(`council:${clientIp(req)}`, 20, 3600))) return tooMany()
 */
import { NextResponse } from 'next/server'
import { timingSafeEqual } from 'crypto'
import type { User } from '@supabase/supabase-js'
import { createSupabaseServer } from '@/lib/supabase/server'
import { createSupabaseAdmin } from '@/lib/supabase/admin'
import { isOwnerEmail } from '@/lib/owner'

/** Constant-time string compare. Empty expected value never matches. */
export function safeEqual(given: string | null | undefined, expected: string | null | undefined): boolean {
  if (!given || !expected) return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** The signed-in person, as the auth server says — or null. */
export async function getVerifiedUser(): Promise<User | null> {
  try {
    const sb = await createSupabaseServer()
    if (!sb) return null
    const { data } = await sb.auth.getSession()
    return data.session?.user ?? null
  } catch {
    return null
  }
}

/** Verified user from a `Authorization: Bearer <supabase access token>` header — or null. */
export async function getBearerUser(req: Request): Promise<User | null> {
  const h = req.headers.get('authorization') || ''
  const m = /^Bearer\s+(.+)$/i.exec(h)
  if (!m) return null
  const admin = createSupabaseAdmin()
  if (!admin) return null
  try {
    const { data, error } = await admin.auth.getUser(m[1].trim())
    if (error || !data?.user) return null
    return data.user
  } catch {
    return null
  }
}

export async function requireUser(): Promise<{ user: User; denied: null } | { user: null; denied: NextResponse }> {
  const user = await getVerifiedUser()
  if (!user) return { user: null, denied: NextResponse.json({ error: 'Sign in required' }, { status: 401 }) }
  return { user, denied: null }
}

/** Owner email, profiles.is_admin or profiles.plan = 'owner'. Read with the service role. */
export async function isAdminUser(user: Pick<User, 'id' | 'email'> | null): Promise<boolean> {
  if (!user) return false
  if (isOwnerEmail(user.email)) return true
  const admin = createSupabaseAdmin()
  if (!admin) return false
  try {
    const { data } = await admin.from('profiles').select('is_admin, plan').eq('id', user.id).maybeSingle()
    return data?.is_admin === true || data?.plan === 'owner'
  } catch {
    return false
  }
}

/** null when the caller is a verified admin; otherwise the 401/403 to return. */
export async function requireAdmin(): Promise<NextResponse | null> {
  const user = await getVerifiedUser()
  if (!user) return NextResponse.json({ error: 'Sign in required' }, { status: 401 })
  if (!(await isAdminUser(user))) return NextResponse.json({ error: 'Admins only' }, { status: 403 })
  return null
}

/** Same as requireAdmin but also hands back the admin user. */
export async function requireAdminUser(): Promise<{ user: User; denied: null } | { user: null; denied: NextResponse }> {
  const user = await getVerifiedUser()
  if (!user) return { user: null, denied: NextResponse.json({ error: 'Sign in required' }, { status: 401 }) }
  if (!(await isAdminUser(user))) return { user: null, denied: NextResponse.json({ error: 'Admins only' }, { status: 403 }) }
  return { user, denied: null }
}

/**
 * Vercel cron (and our own schedulers) send `Authorization: Bearer $CRON_SECRET`.
 * No other header counts — a client can send `x-vercel-cron` itself.
 */
export function cronAuthorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return false
  return safeEqual(req.headers.get('authorization'), `Bearer ${secret}`)
}

export function cronDenied(): NextResponse {
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
}

/** The caller's IP as Vercel's edge saw it (the platform overwrites these headers). */
export function clientIp(req: Request): string {
  const h = req.headers
  const raw = h.get('x-vercel-forwarded-for') || h.get('x-real-ip') || h.get('x-forwarded-for') || ''
  return raw.split(',')[0].trim() || 'unknown'
}

/**
 * Fixed-window counter in Postgres (api_rate_limit_hit). true = allowed.
 * Fails closed: if the counter cannot be read, the expensive call does not run.
 */
export async function rateLimit(key: string, limit: number, windowSeconds: number): Promise<boolean> {
  const admin = createSupabaseAdmin()
  if (!admin) return false
  try {
    const { data, error } = await admin.rpc('api_rate_limit_hit', {
      p_key: key.slice(0, 200),
      p_window_seconds: windowSeconds,
      p_limit: limit,
    })
    if (error) {
      console.error('[rate-limit] counter unavailable, refusing:', error.message)
      return false
    }
    return data === true
  } catch (err) {
    console.error('[rate-limit] counter unavailable, refusing:', err instanceof Error ? err.message : err)
    return false
  }
}

export function tooMany(message = 'Too many requests — try again later'): NextResponse {
  return NextResponse.json({ error: message }, { status: 429 })
}

/** Scheduler with CRON_SECRET, or a verified admin pressing "run now". null = allowed. */
export async function cronOrAdmin(req: Request): Promise<NextResponse | null> {
  if (cronAuthorized(req)) return null
  return requireAdmin()
}

/**
 * Is this CRM location one the caller may act on? Admins: any. Anyone else:
 * the sub-account provisioning created for them, or a location they connected
 * with their own key (console/crm/locations checks the key reaches it before
 * saving). A location id in a request body, profile or self-written row proves nothing.
 */
export async function ownsLocation(user: Pick<User, 'id' | 'email'>, locationId: string | null | undefined): Promise<boolean> {
  const loc = String(locationId || '').trim()
  if (!loc) return false
  if (await isAdminUser(user)) return true
  const admin = createSupabaseAdmin()
  if (!admin) return false
  const { data: account } = await admin
    .from('user_crm_accounts').select('location_id, metadata').eq('user_id', user.id).maybeSingle()
  if (!account) return false
  const meta = (account.metadata as Record<string, unknown>) || {}
  // The sub-account provisioning created for them.
  if (meta.provisioned_via && String(account.location_id || '').trim() === loc) return true
  // A location they connected with a key that was checked against that location.
  const pits = (meta.pit_tokens as Record<string, unknown> | undefined) || {}
  return Object.prototype.hasOwnProperty.call(pits, loc) && !!pits[loc]
}

/** Verified user who owns `locationId`. denied = 401 (no session) or 403 (not theirs). */
export async function requireLocation(locationId: string | null | undefined): Promise<{ user: User; denied: null } | { user: null; denied: NextResponse }> {
  const { user, denied } = await requireUser()
  if (denied) return { user: null, denied }
  if (!(await ownsLocation(user, locationId))) {
    return { user: null, denied: NextResponse.json({ error: 'That location is not on your account' }, { status: 403 }) }
  }
  return { user, denied: null }
}
