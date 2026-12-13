import { NextRequest, NextResponse } from 'next/server'
import { createSupabaseServer } from '@/lib/supabase/server'
import { listAgents, createAgent } from '@/lib/agent-studio'
import { getOwnCrmAccount } from '@/lib/crm-provisioning'
import { CRM_PLAN_REQUIRED_MESSAGE, isOwnerOrAdmin } from '@/lib/crm-eligibility'

export const dynamic = 'force-dynamic'

/**
 * GET /api/console/agent-studio/agents
 *
 * List the agents in the current user's OWN CRM sub-account.
 *
 * A user without one (every free account) sees only the default assistant, by
 * id and a display name. The shared platform location's agent list is
 * returned only to the owner / an admin: those agents are the platform's, not
 * the user's (2026-12-12).
 */
export async function GET() {
  const supabase = await createSupabaseServer()
  if (!supabase) {
    return NextResponse.json({ agents: [] })
  }

  const user = (await supabase.auth.getSession()).data.session?.user ?? null
  if (!user) {
    return NextResponse.json({ agents: [] }, { status: 401 })
  }

  const account = await getOwnCrmAccount(user.id)
  const locationId = account?.location_id
    || (await isOwnerOrAdmin(user.id) ? (process.env.CRM_AGENT_STUDIO_LOCATION_ID || '').trim() : '')

  if (!locationId) {
    const defaultAgentId = (process.env.CRM_AGENT_STUDIO_AGENT_ID || '').trim()
    return NextResponse.json({
      agents: defaultAgentId ? [{ id: defaultAgentId, name: '0n Assistant', status: 'active' }] : [],
      hasAccount: false,
    })
  }

  try {
    const result = await listAgents(locationId, { isPublished: true })
    return NextResponse.json({
      agents: result.agents || [],
      locationId,
      hasAccount: !!account,
    })
  } catch (err) {
    return NextResponse.json({
      agents: [],
      error: err instanceof Error ? err.message : 'Failed to list agents',
    })
  }
}

/**
 * POST /api/console/agent-studio/agents
 *
 * Create a new Agent Studio agent in the user's OWN CRM sub-account (the owner
 * / an admin may also use the shared platform location). 403 for anyone else.
 */
export async function POST(request: NextRequest) {
  const supabase = await createSupabaseServer()
  if (!supabase) {
    return NextResponse.json({ error: 'Auth not configured' }, { status: 500 })
  }

  const user = (await supabase.auth.getSession()).data.session?.user ?? null
  if (!user) {
    return NextResponse.json({ error: 'Not authenticated' }, { status: 401 })
  }

  const body = await request.json()
  const { name, description } = body

  if (!name?.trim()) {
    return NextResponse.json({ error: 'Agent name is required' }, { status: 400 })
  }

  // Agents are created only in the user's OWN sub-account. The shared platform
  // location is open to the owner / an admin only.
  const account = await getOwnCrmAccount(user.id)
  const locationId = account?.location_id
    || (await isOwnerOrAdmin(user.id) ? (process.env.CRM_AGENT_STUDIO_LOCATION_ID || '').trim() : '')
  if (!locationId) {
    return NextResponse.json({ error: CRM_PLAN_REQUIRED_MESSAGE, planRequired: true }, { status: 403 })
  }

  try {
    const agent = await createAgent({
      locationId,
      name: name.trim(),
      description: description?.trim() || undefined,
    })

    return NextResponse.json({ agent, success: true }, { status: 201 })
  } catch (err) {
    console.error('[agent-studio] Create agent error:', err)
    return NextResponse.json({
      error: err instanceof Error ? err.message : 'Failed to create agent',
    }, { status: 500 })
  }
}
