/**
 * GET /api/console/contacts
 * Returns contacts from the active CRM sub-location
 * Query params: locationId, search, limit, startAfter
 */

import { NextRequest, NextResponse } from 'next/server'
import { locationPit, requireCrmPit } from '@/lib/crm-pits'
import { createSupabaseServer } from '@/lib/supabase/server'
import { getOwnCrmAccount } from '@/lib/crm-provisioning'
import { isOwnerOrAdmin } from '@/lib/crm-eligibility'

export const dynamic = 'force-dynamic'

const CRM_API = 'https://services.leadconnectorhq.com'

// PIT by location; any other location uses the agency key (env CRM_API_KEY).
// Throws, naming the env var, when the token it needs is not set.
function getPIT(locationId: string): string {
  if (locationId === '6MSqx0trfxgLxeHBJE1k' && process.env.CRM_ROCKETOPP_PIT) {
    return process.env.CRM_ROCKETOPP_PIT
  }
  return locationPit(locationId) ?? requireCrmPit('CRM_API_KEY')
}

/**
 * Signed-in only. A person reads contacts from their OWN CRM sub-account; the
 * owner / an admin may read any location the platform holds a key for.
 */
async function allowedLocation(req: NextRequest): Promise<{ locationId: string } | { status: number; error: string }> {
  const supabase = await createSupabaseServer()
  const user = supabase ? (await supabase.auth.getSession()).data.session?.user ?? null : null
  if (!user) return { status: 401, error: 'Not authenticated' }

  const asked = (req.nextUrl.searchParams.get('locationId') || '').trim()
  if (await isOwnerOrAdmin(user.id)) return { locationId: asked || 'nphConTwfHcVE1oA0uep' }

  const own = (await getOwnCrmAccount(user.id))?.location_id?.trim() || ''
  if (!own) return { status: 403, error: 'Connect your own CRM to see its contacts.' }
  if (asked && asked !== own) return { status: 403, error: 'You can only see contacts in your own CRM.' }
  return { locationId: own }
}

export async function GET(req: NextRequest) {
  const gate = await allowedLocation(req)
  if ('error' in gate) return NextResponse.json({ error: gate.error }, { status: gate.status })
  const locationId = gate.locationId
  const search = req.nextUrl.searchParams.get('search') || ''
  const limit = parseInt(req.nextUrl.searchParams.get('limit') || '20')
  const startAfter = req.nextUrl.searchParams.get('startAfter') || ''

  try {
    const pit = getPIT(locationId)
    let url = `${CRM_API}/contacts/?locationId=${locationId}&limit=${limit}`
    if (search) url += `&query=${encodeURIComponent(search)}`
    if (startAfter) url += `&startAfter=${startAfter}&startAfterId=${startAfter}`

    const res = await fetch(url, {
      headers: {
        'Authorization': `Bearer ${pit}`,
        'Version': '2021-07-28',
      },
      signal: AbortSignal.timeout(15000),
    })

    if (!res.ok) {
      const err = await res.text()
      return NextResponse.json({ error: `CRM ${res.status}: ${err}` }, { status: res.status })
    }

    const data = await res.json()
    const contacts = (data.contacts || []).map((c: Record<string, unknown>) => ({
      id: c.id,
      firstName: c.firstName || '',
      lastName: c.lastName || '',
      name: `${c.firstName || ''} ${c.lastName || ''}`.trim() || c.email || 'Unknown',
      email: c.email || '',
      phone: c.phone || '',
      tags: c.tags || [],
      source: c.source || '',
      dateAdded: c.dateAdded || c.dateCreated,
      lastActivity: c.lastActivity,
      companyName: c.companyName || '',
    }))

    return NextResponse.json({
      contacts,
      count: contacts.length,
      total: data.meta?.total || contacts.length,
      startAfter: data.meta?.startAfter || data.meta?.nextPageUrl ? contacts[contacts.length - 1]?.id : null,
    })
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 })
  }
}
