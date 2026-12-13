import { NextRequest, NextResponse } from 'next/server'
import { randomBytes, createHmac } from 'crypto'
import { createClient } from '@supabase/supabase-js'
import { provisionUser, getUserCrmAccount } from '@/lib/crm-provisioning'
import { sendWelcomeEmail } from '@/lib/crm-sync'
import { stripe } from '@/lib/stripe'

export const dynamic = 'force-dynamic'

const TOKEN_SECRET = process.env.EXTENSION_TOKEN_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || 'fallback-secret'

function getAdmin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )
}

// Rate limiting: 1 request per 5 seconds per device_code
const pollLimitMap = new Map<string, number>()

function checkPollLimit(deviceCode: string): boolean {
  const now = Date.now()
  const lastPoll = pollLimitMap.get(deviceCode) || 0
  if (now - lastPoll < 4500) return false // 4.5s tolerance
  pollLimitMap.set(deviceCode, now)
  return true
}

function generateToken(userId: string): string {
  const payload = `${userId}:${Date.now()}:${randomBytes(16).toString('hex')}`
  const signature = createHmac('sha256', TOKEN_SECRET).update(payload).digest('hex')
  return Buffer.from(`${payload}:${signature}`).toString('base64url')
}

function generateRefreshToken(): string {
  return randomBytes(48).toString('base64url')
}

/**
 * POST /api/auth/device/token — Poll for device authorization
 * CLI calls this every 5 seconds with device_code until approved.
 */
export async function POST(request: NextRequest) {
  let body: { device_code?: string }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const { device_code } = body
  if (!device_code) {
    return NextResponse.json({ error: 'device_code required' }, { status: 400 })
  }

  if (!checkPollLimit(device_code)) {
    return NextResponse.json({ error: 'slow_down', message: 'Poll interval is 5 seconds' }, { status: 429 })
  }

  const admin = getAdmin()

  // Look up the device code
  const { data: dc, error } = await admin
    .from('device_codes')
    .select('*')
    .eq('device_code', device_code)
    .maybeSingle()

  if (error || !dc) {
    return NextResponse.json({ error: 'Invalid device code' }, { status: 404 })
  }

  // Check expiration
  if (new Date(dc.expires_at) < new Date()) {
    await admin.from('device_codes').update({ status: 'expired' }).eq('id', dc.id)
    pollLimitMap.delete(device_code)
    return NextResponse.json({ error: 'expired', message: 'Device code expired. Run 0nmcp login again.' }, { status: 410 })
  }

  // Check status
  if (dc.status === 'denied') {
    pollLimitMap.delete(device_code)
    return NextResponse.json({ error: 'access_denied', message: 'Authorization denied by user.' }, { status: 403 })
  }

  if (dc.status === 'pending') {
    return NextResponse.json({ error: 'authorization_pending', message: 'Waiting for user approval...' }, { status: 428 })
  }

  if (dc.status === 'approved' && dc.user_id) {
    // Generate tokens
    const accessToken = generateToken(dc.user_id)
    const refreshToken = generateRefreshToken()

    const tokenHash = createHmac('sha256', TOKEN_SECRET).update(accessToken).digest('hex')
    const refreshHash = createHmac('sha256', TOKEN_SECRET).update(refreshToken).digest('hex')

    const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'

    // Insert api_tokens record — fail closed: a token whose record was not stored must not be issued
    const { error: tokenInsertError } = await admin.from('api_tokens').insert({
      user_id: dc.user_id,
      token_hash: tokenHash,
      refresh_token_hash: refreshHash,
      device_name: dc.device_name || 'CLI Device',
      platform: dc.platform || 'cli',
      last_used_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(), // 1 hour
    })
    if (tokenInsertError) {
      console.error('[device-auth] api_tokens insert failed:', tokenInsertError.message)
      return NextResponse.json({ error: 'token_unavailable', message: 'Could not issue a token. Try again later.' }, { status: 500 })
    }

    // Mark device code as consumed (delete it)
    await admin.from('device_codes').delete().eq('id', dc.id)

    // Get user profile
    const { data: profile } = await admin
      .from('profiles')
      .select('full_name, email')
      .eq('id', dc.user_id)
      .maybeSingle()

    // Get email from auth.users if not in profile
    let email = profile?.email
    if (!email) {
      const { data: authUser } = await admin.auth.admin.getUserById(dc.user_id)
      email = authUser?.user?.email
    }

    // Log auth event
    await admin.from('auth_events').insert({
      user_id: dc.user_id,
      event_type: 'device_approved',
      platform: dc.platform || 'cli',
      device_name: dc.device_name || 'CLI Device',
      ip_address: ip,
      metadata: {},
    })

    pollLimitMap.delete(device_code)

    // Auto-provision CRM + Stripe + welcome email (non-blocking)
    if (email) {
      autoProvisionCLIUser(dc.user_id, email, profile?.full_name || null).catch(() => {})
    }

    return NextResponse.json({
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: 3600, // 1 hour
      user: {
        id: dc.user_id,
        email: email || null,
        name: profile?.full_name || null,
      },
    })
  }

  return NextResponse.json({ error: 'Unknown status' }, { status: 500 })
}

/**
 * Auto-provision everything for a new CLI user.
 * Fires in background — never blocks the token response.
 */
async function autoProvisionCLIUser(userId: string, email: string, fullName: string | null) {
  const admin = getAdmin()

  // Check current profile state
  const { data: profile } = await admin
    .from('profiles')
    .select('crm_contact_id, stripe_customer_id, company')
    .eq('id', userId)
    .single()

  // 1. CRM sub-account — provisionUser() creates one only on a $97+/mo plan
  //    (or owner/admin); a free CLI sign-up gets nothing here by design.
  if (!profile?.crm_contact_id) {
    try {
      const existing = await getUserCrmAccount(userId).catch(() => null)
      if (!existing) {
        const result = await provisionUser({
          userId,
          email,
          fullName: fullName || email.split('@')[0],
          company: profile?.company || '',
        })
        if (result.success) console.log(`[device-auth] CRM provisioned: ${email} → ${result.locationId}`)
        else if (result.planRequired) console.log(`[device-auth] No CRM sub-account for ${email}: no $97+/mo plan`)
      }
    } catch (err) {
      console.error('[device-auth] CRM provision failed:', err instanceof Error ? err.message : err)
    }
  }

  // 2. Stripe customer
  if (!profile?.stripe_customer_id) {
    try {
      const customer = await stripe.customers.create({
        email,
        name: fullName || email.split('@')[0],
        metadata: { supabase_user_id: userId, source: '0nmcp-cli' },
      })
      await admin.from('profiles').update({ stripe_customer_id: customer.id }).eq('id', userId)
      console.log(`[device-auth] Stripe customer: ${email} → ${customer.id}`)
    } catch (err) {
      console.error('[device-auth] Stripe failed:', err instanceof Error ? err.message : err)
    }
  }

  // 3. Welcome email
  try {
    await sendWelcomeEmail(email, fullName || undefined)
  } catch {
    // Non-fatal
  }
}
