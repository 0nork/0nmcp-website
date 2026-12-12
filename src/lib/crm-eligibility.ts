/**
 * Who may get their OWN CRM sub-account (a new location under the agency).
 *
 * Owner ruling 2026-12-12: "Free app, paid CRM." A free or sub-$97 account gets
 * the app / AI layer and never its own CRM sub-account. A sub-account comes only
 * with an active plan of $97/mo or more, or for the owner / an admin.
 *
 * Every code path that creates a location must ask this first. It fails CLOSED:
 * if the plan cannot be read, nothing is created and the reason is logged.
 *
 * The plan is read from Stripe, not from profiles.plan, because profiles.plan
 * is written at checkout (including the first day of a $0 trial) and is never
 * told about past_due. Only subscriptions Stripe reports as `active` count;
 * `trialing` does not, because a trial is $0.
 */

import { createClient } from '@supabase/supabase-js'
import * as Sentry from '@sentry/nextjs'
import { stripe } from '@/lib/stripe'
import { isOwnerEmail } from '@/lib/owner'

export const CRM_MIN_MONTHLY_USD = 97

/** Shown to a signed-in user who asks for a CRM they cannot have yet. */
export const CRM_PLAN_REQUIRED_MESSAGE =
  'Connect the CRM you already have. Your own CRM account comes with a plan of $97/mo or more.'

export interface CrmEligibility {
  eligible: boolean
  reason: 'owner' | 'admin' | 'paid_plan' | 'no_paid_plan' | 'no_profile' | 'check_failed'
  monthlyUsd?: number
}

function getAdmin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )
}

type LooseCoupon = { percent_off?: number | null; amount_off?: number | null } | null | undefined
type LooseDiscount = string | { coupon?: LooseCoupon; source?: { coupon?: LooseCoupon | string } } | null

function couponOf(d: LooseDiscount): LooseCoupon {
  if (!d || typeof d === 'string') return null
  if (d.coupon) return d.coupon
  const c = d.source?.coupon
  return c && typeof c !== 'string' ? c : null
}

/** Monthly cents a price charges for `quantity` units. Non-recurring or tiered (no unit_amount) = 0. */
function monthlyCents(
  price: { unit_amount: number | null; recurring: { interval: string; interval_count: number } | null },
  quantity: number,
): number {
  const r = price.recurring
  if (!r || price.unit_amount == null) return 0
  const count = r.interval_count || 1
  const months =
    r.interval === 'year' ? 12 * count
      : r.interval === 'month' ? count
        : r.interval === 'week' ? (count * 12) / 52
          : (count * 12) / 365 // day
  return (price.unit_amount * quantity) / months
}

type LooseSub = {
  status: string
  items: { data: Array<{ price: unknown; quantity?: number | null }> }
  discounts?: unknown[] | null
}

/** Monthly USD a single subscription charges, after a percent or amount coupon. */
function subscriptionMonthlyUsd(sub: LooseSub): number {
  let cents = 0
  for (const item of sub.items.data) {
    cents += monthlyCents(item.price as Parameters<typeof monthlyCents>[0], item.quantity ?? 1)
  }
  for (const d of (sub.discounts || []) as LooseDiscount[]) {
    const c = couponOf(d)
    if (c?.percent_off) cents = cents * (1 - c.percent_off / 100)
    if (c?.amount_off) cents = Math.max(0, cents - c.amount_off)
  }
  return cents / 100
}

/**
 * Highest monthly amount (USD) of any single ACTIVE subscription on a Stripe
 * customer, after a percent or amount coupon. 0 when there is none.
 */
export async function activeMonthlyUsdForCustomer(customerId: string): Promise<number> {
  const subs = await stripe.subscriptions.list({
    customer: customerId,
    status: 'active',
    limit: 20,
    expand: ['data.discounts'],
  })
  let best = 0
  for (const sub of subs.data) best = Math.max(best, subscriptionMonthlyUsd(sub as unknown as LooseSub))
  return best
}

/**
 * Is this one subscription ACTIVE (not trialing, not past_due) and $97/mo or
 * more after discounts? Used where the caller names the subscription.
 */
export async function subscriptionQualifiesForCrm(subscriptionId: string): Promise<{ ok: boolean; status?: string; monthlyUsd?: number }> {
  try {
    const sub = await stripe.subscriptions.retrieve(subscriptionId, { expand: ['discounts'] })
    const monthlyUsd = subscriptionMonthlyUsd(sub as unknown as LooseSub)
    return { ok: sub.status === 'active' && monthlyUsd >= CRM_MIN_MONTHLY_USD, status: sub.status, monthlyUsd }
  } catch (err) {
    console.error('[crm-eligibility] subscription check failed — refusing to create a CRM sub-account:', err instanceof Error ? err.message : err)
    return { ok: false }
  }
}

/**
 * Owner or admin only (no Stripe call). These are the only accounts that may
 * fall back to the platform's own CRM location and keys. Fails closed.
 */
export async function isOwnerOrAdmin(userId: string): Promise<boolean> {
  try {
    const { data: profile } = await getAdmin()
      .from('profiles')
      .select('email, plan, is_admin')
      .eq('id', userId)
      .maybeSingle()
    if (!profile) return false
    return isOwnerEmail(profile.email) || profile.plan === 'owner' || profile.is_admin === true
  } catch (err) {
    console.error('[crm-eligibility] owner/admin check failed:', err instanceof Error ? err.message : err)
    return false
  }
}

/**
 * May this user get their own CRM sub-account?
 * Owner email, profiles.plan = 'owner', profiles.is_admin, or an active Stripe
 * subscription of $97/mo or more. Anything else — including an unreadable plan — is no.
 */
export async function checkCrmEligibility(userId: string): Promise<CrmEligibility> {
  try {
    const admin = getAdmin()
    const { data: profile } = await admin
      .from('profiles')
      .select('email, plan, is_admin, stripe_customer_id')
      .eq('id', userId)
      .maybeSingle()

    if (!profile) return { eligible: false, reason: 'no_profile' }
    if (isOwnerEmail(profile.email) || profile.plan === 'owner') return { eligible: true, reason: 'owner' }
    if (profile.is_admin === true) return { eligible: true, reason: 'admin' }
    if (!profile.stripe_customer_id) return { eligible: false, reason: 'no_paid_plan', monthlyUsd: 0 }

    const monthlyUsd = await activeMonthlyUsdForCustomer(profile.stripe_customer_id)
    return monthlyUsd >= CRM_MIN_MONTHLY_USD
      ? { eligible: true, reason: 'paid_plan', monthlyUsd }
      : { eligible: false, reason: 'no_paid_plan', monthlyUsd }
  } catch (err) {
    console.error('[crm-eligibility] plan check failed — refusing to create a CRM sub-account:', err instanceof Error ? err.message : err)
    Sentry.captureException(err, { tags: { area: 'crm-eligibility' }, extra: { userId } })
    return { eligible: false, reason: 'check_failed' }
  }
}

/**
 * Same rule for a Stripe Checkout Session that is not tied to a profile
 * (e.g. a product webhook). Paid now, and the recurring part is $97/mo or more
 * AFTER discounts (amount_subtotal - amount_discount per line, tax excluded).
 * One-time lines (a lifetime licence) count as 0: they never carry a CRM.
 */
export async function checkoutQualifiesForCrm(sessionId: string, paymentStatus: string | null | undefined): Promise<boolean> {
  if (paymentStatus !== 'paid') return false // trials report 'no_payment_required'
  try {
    const items = await stripe.checkout.sessions.listLineItems(sessionId, { limit: 20 })
    let cents = 0
    for (const li of items.data) {
      const price = li.price as unknown as Parameters<typeof monthlyCents>[0] | null
      if (!price?.recurring) continue
      const charged = Math.max(0, (li.amount_subtotal ?? 0) - (li.amount_discount ?? 0))
      // monthlyCents of a 1-unit price with unit_amount = what was charged for the line
      cents += monthlyCents({ unit_amount: charged, recurring: price.recurring }, 1)
    }
    return cents / 100 >= CRM_MIN_MONTHLY_USD
  } catch (err) {
    console.error('[crm-eligibility] checkout check failed — refusing to create a CRM sub-account:', err instanceof Error ? err.message : err)
    return false
  }
}
