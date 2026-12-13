import { createClient, SupabaseClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'
import { isOwnerOrAdmin, CRM_PLAN_REQUIRED_MESSAGE } from '@/lib/crm-eligibility'

export const CRM_BASE = 'https://services.leadconnectorhq.com'
export const CRM_VERSION = '2021-07-28'

interface CrmConfig {
  locationId: string
  pitToken: string
}

/** Returned instead of a config when the user has no CRM this app may use for them. */
export interface CrmPlanRequired {
  planRequired: true
  message: string
}

export function isPlanRequired(c: CrmConfig | CrmPlanRequired): c is CrmPlanRequired {
  return (c as CrmPlanRequired).planRequired === true
}

/**
 * The platform's own locations. Only the owner / an admin may work in them, and
 * no customer is ever bound to one (crm-provisioning.ts, the agent-studio
 * console routes). Ids are trimmed: a stored id with a trailing newline must
 * still match.
 */
export function sharedLocationIds(): Set<string> {
  return new Set(
    [
      process.env.CRM_LOCATION_ID,
      process.env.CRM_COMMUNITY_LOCATION_ID,
      process.env.CRM_AGENT_STUDIO_LOCATION_ID,
      'nphConTwfHcVE1oA0uep',
    ]
      .map((v) => (v || '').trim())
      .filter(Boolean),
  )
}

export function isSharedLocation(id: string | null | undefined): boolean {
  const v = (id || '').trim()
  return !!v && sharedLocationIds().has(v)
}

/**
 * Get the user's active CRM location + PIT token from user_crm_accounts.
 *
 * Fixed 2026-12-12 ("free app, paid CRM"): the platform's own location and keys
 * (env CRM_LOCATION_ID / CRM_PIT) are used ONLY for the owner or an admin. A
 * customer works in a CRM they connected (their own PIT) or the sub-account
 * that was created for them. Anyone else gets { planRequired } and the routes
 * answer "Connect the CRM you already have" — never RocketOpp's contacts.
 */
export async function getUserCrmConfig(
  supabase: SupabaseClient
): Promise<CrmConfig | CrmPlanRequired | null> {
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return null

  const admin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )

  const privileged = await isOwnerOrAdmin(user.id)
  const envPit = process.env.CRM_PIT || process.env.CRM_API_KEY || ''
  const planRequired: CrmPlanRequired = { planRequired: true, message: CRM_PLAN_REQUIRED_MESSAGE }

  const { data: account } = await admin
    .from('user_crm_accounts')
    .select('location_id, metadata')
    .eq('user_id', user.id)
    .maybeSingle()

  if (!account) {
    if (!privileged) return planRequired
    return {
      locationId: (process.env.CRM_LOCATION_ID || process.env.CRM_COMMUNITY_LOCATION_ID || '').trim(),
      pitToken: envPit,
    }
  }

  const meta = (account.metadata as Record<string, unknown>) || {}
  const ownLocation = String(account.location_id || '').trim()
  const activeLocation = String((meta.active_location as string) || ownLocation).trim()
  const pitMap = (meta.pit_tokens as Record<string, string> | undefined) || {}
  const userPit = pitMap[activeLocation] || (meta.pit_token as string | undefined) || ''

  // A key the user connected themselves: their own CRM, governed by their key.
  if (userPit) return { locationId: activeLocation, pitToken: userPit }

  // The platform's key: owner/admin anywhere; a customer only in the
  // sub-account created for them, never in one of the platform's own locations.
  const shared = sharedLocationIds()
  if (privileged) return { locationId: activeLocation, pitToken: envPit }
  // "The sub-account created for them" = a row written by provisioning
  // (metadata.provisioned_via). A row a user wrote themselves never unlocks
  // the platform key, whatever location id it names.
  if (meta.provisioned_via && activeLocation && activeLocation === ownLocation && !shared.has(activeLocation)) {
    return { locationId: activeLocation, pitToken: envPit }
  }
  return planRequired
}

/**
 * Build CRM API headers using a specific PIT token.
 */
export function getCrmHeaders(pitToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${pitToken}`,
    'Content-Type': 'application/json',
    Version: CRM_VERSION,
  }
}

/**
 * The answer a console CRM route gives a user with no CRM it may use.
 * GET → 200 with the empty shape the view expects, so the page renders the
 * message instead of an error. Writes → 403 with the same message.
 */
export function crmPlanRequiredResponse(
  c: CrmPlanRequired,
  empty?: Record<string, unknown>,
): NextResponse {
  if (empty) return NextResponse.json({ ...empty, planRequired: true, message: c.message })
  return NextResponse.json({ error: c.message, planRequired: true, message: c.message }, { status: 403 })
}
