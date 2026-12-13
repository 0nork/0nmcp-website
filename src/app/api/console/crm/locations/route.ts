import { NextRequest, NextResponse } from 'next/server'
import { createSupabaseServer } from '@/lib/supabase/server'
import { createClient } from '@supabase/supabase-js'
import { isOwnerOrAdmin, CRM_PLAN_REQUIRED_MESSAGE } from '@/lib/crm-eligibility'

export const dynamic = 'force-dynamic'

const DEFAULT_LOCATION_ID = process.env.CRM_LOCATION_ID || 'nphConTwfHcVE1oA0uep'

interface LocationEntry {
  id: string
  name: string
  isActive: boolean
}

/**
 * GET /api/console/crm/locations
 * Returns all locations the user has access to.
 */
export async function GET() {
  const supabase = await createSupabaseServer()
  if (!supabase) {
    return NextResponse.json({ error: 'Auth not configured' }, { status: 500 })
  }

  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const admin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )

  const { data: account } = await admin
    .from('user_crm_accounts')
    .select('location_id, metadata')
    .eq('user_id', user.id)
    .maybeSingle()

  // The platform's own location is listed for the owner / an admin only.
  // Everyone else sees the CRM they connected (or the one created for them).
  const privileged = await isOwnerOrAdmin(user.id)

  const meta = (account?.metadata as Record<string, unknown>) || {}
  const activeLocation =
    (meta.active_location as string) || account?.location_id || (privileged ? DEFAULT_LOCATION_ID : '')
  const additionalLocations = (meta.additional_locations as Array<{ id: string; name: string }>) || []

  const locations: LocationEntry[] = []

  if (privileged) {
    locations.push({
      id: DEFAULT_LOCATION_ID,
      name: '0nMCP (Default)',
      isActive: activeLocation === DEFAULT_LOCATION_ID,
    })
  }

  // Include the user's primary location if different from default
  if (account?.location_id && account.location_id !== DEFAULT_LOCATION_ID) {
    locations.push({
      id: account.location_id,
      name: (meta.location_name as string) || 'Primary Location',
      isActive: activeLocation === account.location_id,
    })
  }

  // Include any additional locations from metadata
  for (const loc of additionalLocations) {
    if (!locations.some((l) => l.id === loc.id)) {
      locations.push({
        id: loc.id,
        name: loc.name || loc.id,
        isActive: activeLocation === loc.id,
      })
    }
  }

  return NextResponse.json({
    locations,
    activeLocationId: activeLocation,
    ...(locations.length === 0 ? { planRequired: true, message: CRM_PLAN_REQUIRED_MESSAGE } : {}),
  })
}

/**
 * POST /api/console/crm/locations
 * Set the user's active location. Body: { locationId, pitToken? }
 */
/** Does this key actually open this location? One read against the CRM. */
async function pitReachesLocation(pit: string, locationId: string): Promise<boolean> {
  try {
    const res = await fetch(`https://services.leadconnectorhq.com/locations/${encodeURIComponent(locationId)}`, {
      headers: { Authorization: `Bearer ${pit}`, Version: '2021-07-28', Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    })
    return res.ok
  } catch {
    return false
  }
}

export async function POST(request: NextRequest) {
  const supabase = await createSupabaseServer()
  if (!supabase) {
    return NextResponse.json({ error: 'Auth not configured' }, { status: 500 })
  }

  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const { locationId, pitToken, name, action } = body as {
    locationId?: string
    pitToken?: string
    name?: string
    action?: 'add' | 'update' | 'remove' | undefined
  }

  if (!locationId || !/^[A-Za-z0-9_-]{6,64}$/.test(locationId)) {
    return NextResponse.json({ error: 'A valid locationId is required' }, { status: 400 })
  }

  const admin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )

  // Get existing account
  const { data: existing } = await admin
    .from('user_crm_accounts')
    .select('id, location_id, metadata')
    .eq('user_id', user.id)
    .maybeSingle()

  // Binding a location decides which CRM this account works in (and, for the
  // sub-account provisioning made, whether the platform key is used). So a
  // non-admin may only bind a location they prove with a key that reaches it,
  // or switch back to one already proven / provisioned for them.
  const privileged = await isOwnerOrAdmin(user.id)
  if (!privileged && action !== 'remove') {
    if (pitToken) {
      if (!(await pitReachesLocation(pitToken, locationId))) {
        return NextResponse.json({ error: 'That key does not open this location. Check the location id and key.' }, { status: 403 })
      }
    } else {
      const meta0 = (existing?.metadata as Record<string, unknown>) || {}
      const pits0 = (meta0.pit_tokens as Record<string, string> | undefined) || {}
      const provisionedHere = !!meta0.provisioned_via && String(existing?.location_id || '').trim() === locationId
      const allowedWithoutKey = action === 'update' ? !!pits0[locationId] || provisionedHere : !!pits0[locationId] || provisionedHere
      if (!allowedWithoutKey) {
        return NextResponse.json({ error: 'Add this location with its private integration key first.' }, { status: 403 })
      }
    }
  }

  const currentMeta = (existing?.metadata as Record<string, unknown>) || {}
  const additionalLocations = (currentMeta.additional_locations as Array<{ id: string; name: string; pitToken?: string }>) || []

  // Handle add/update/remove actions for managing location list
  if (action === 'add') {
    // Add a new location to the list
    if (!additionalLocations.some(l => l.id === locationId)) {
      additionalLocations.push({ id: locationId, name: name || locationId, pitToken: pitToken || undefined })
    }
    const updatedMeta: Record<string, unknown> = { ...currentMeta, additional_locations: additionalLocations }
    // Also store PIT per location
    if (pitToken) {
      const pitMap = (currentMeta.pit_tokens as Record<string, string>) || {}
      pitMap[locationId] = pitToken
      updatedMeta.pit_tokens = pitMap
    }

    if (existing) {
      await admin.from('user_crm_accounts').update({ metadata: updatedMeta }).eq('id', existing.id)
    } else {
      await admin.from('user_crm_accounts').insert({ user_id: user.id, location_id: locationId, metadata: updatedMeta })
    }
    return NextResponse.json({ success: true, action: 'added', locationId })

  } else if (action === 'update') {
    // Update an existing location's name/PIT
    const idx = additionalLocations.findIndex(l => l.id === locationId)
    if (idx >= 0) {
      if (name) additionalLocations[idx].name = name
      if (pitToken) additionalLocations[idx].pitToken = pitToken
    }
    const updatedMeta: Record<string, unknown> = { ...currentMeta, additional_locations: additionalLocations }
    if (pitToken) {
      const pitMap = (currentMeta.pit_tokens as Record<string, string>) || {}
      pitMap[locationId] = pitToken
      updatedMeta.pit_tokens = pitMap
    }
    // Also update primary location name if it matches
    if (existing && locationId === (existing as unknown as { location_id: string }).location_id && name) {
      updatedMeta.location_name = name
    }

    if (existing) {
      await admin.from('user_crm_accounts').update({ metadata: updatedMeta }).eq('id', existing.id)
    }
    return NextResponse.json({ success: true, action: 'updated', locationId })

  } else if (action === 'remove') {
    // Remove a location from the list
    const filtered = additionalLocations.filter((l: { id: string }) => l.id !== locationId)
    const updatedMeta: Record<string, unknown> = { ...currentMeta, additional_locations: filtered }
    // Remove PIT token too
    const pitMap = (currentMeta.pit_tokens as Record<string, string>) || {}
    delete pitMap[locationId]
    updatedMeta.pit_tokens = pitMap

    if (existing) {
      await admin.from('user_crm_accounts').update({ metadata: updatedMeta }).eq('id', existing.id)
    }
    return NextResponse.json({ success: true, action: 'removed', locationId })
  }

  // Default: switch active location
  const updatedMeta: Record<string, unknown> = {
    ...currentMeta,
    active_location: locationId,
    ...(pitToken ? { pit_token: pitToken } : {}),
  }

  if (existing) {
    const { error } = await admin
      .from('user_crm_accounts')
      .update({ metadata: updatedMeta })
      .eq('id', existing.id)

    if (error) {
      return NextResponse.json({ error: 'Failed to update location', details: error.message }, { status: 500 })
    }
  } else {
    const { error } = await admin.from('user_crm_accounts').insert({
      user_id: user.id,
      location_id: locationId,
      metadata: updatedMeta,
    })

    if (error) {
      return NextResponse.json({ error: 'Failed to save location', details: error.message }, { status: 500 })
    }
  }

  return NextResponse.json({
    activeLocationId: locationId,
    success: true,
  })
}
