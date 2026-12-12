import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { isOwnerOrAdmin } from '@/lib/crm-eligibility'

const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)

export async function GET(req: NextRequest) {
  const cookieHeader = req.headers.get('cookie') || ''
  const accountRes = await fetch(new URL('/api/console/account', req.url).toString(), { headers: { cookie: cookieHeader } })
  if (!accountRes.ok) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const account = await accountRes.json()
  const userId = account.id || account.user_id

  const { data: locations } = await supabase
    .from('user_locations')
    .select('*')
    .eq('user_id', userId)
    .order('is_default', { ascending: false })

  const { data: profile } = await supabase
    .from('profiles')
    .select('crm_location_id')
    .eq('id', userId)
    .single()

  const activeId = profile?.crm_location_id || locations?.[0]?.location_id || ''

  return NextResponse.json({
    locations: (locations || []).map(l => ({
      id: l.location_id,
      name: l.location_name,
      domain: l.domain,
      brand: { primary: l.brand_primary, background: l.brand_background || '#141414', accent: l.brand_accent },
      isDefault: l.is_default,
    })),
    count: locations?.length || 0,
    activeId,
  })
}

export async function POST(req: NextRequest) {
  const cookieHeader = req.headers.get('cookie') || ''
  const accountRes = await fetch(new URL('/api/console/account', req.url).toString(), { headers: { cookie: cookieHeader } })
  if (!accountRes.ok) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const account = await accountRes.json()
  const userId = account.id || account.user_id

  const { locationId } = await req.json()
  if (!locationId) return NextResponse.json({ error: 'locationId required' }, { status: 400 })

  // Only a location this account already owns may become its active one. The
  // MCP bridge decrypts the CRM token of profiles.crm_location_id, so an
  // unchecked id here would hand any account another location's CRM.
  const [{ data: owned }, { data: crmAccount }] = await Promise.all([
    supabase.from('user_locations').select('location_id').eq('user_id', userId).eq('location_id', locationId).maybeSingle(),
    supabase.from('user_crm_accounts').select('location_id').eq('user_id', userId).maybeSingle(),
  ])
  const ownsIt = !!owned || crmAccount?.location_id?.trim() === String(locationId).trim()
  if (!ownsIt && !(await isOwnerOrAdmin(userId))) {
    return NextResponse.json({ error: 'That location is not on this account.' }, { status: 403 })
  }

  await supabase.from('profiles').update({ crm_location_id: locationId }).eq('id', userId)
  return NextResponse.json({ active: locationId })
}
