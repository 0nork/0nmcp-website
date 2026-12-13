import { NextResponse, type NextRequest } from 'next/server'
import { createSupabaseServer } from '@/lib/supabase/server'
import { executeAgent, listAgents } from '@/lib/agent-studio'
import { isOwnerOrAdmin, CRM_PLAN_REQUIRED_MESSAGE } from '@/lib/crm-eligibility'
import {
  getOwnCrmAccount,
  getActiveSession,
  upsertSession,
  incrementExecutionCount,
} from '@/lib/crm-provisioning'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

/**
 * POST /api/console/agent-studio/execute
 *
 * Execute a CRM Agent Studio agent: the default assistant, or an agent in the
 * user's own CRM sub-account. Never creates a CRM account.
 * Handles session persistence for multi-turn conversations.
 */
export async function POST(request: NextRequest) {
  const supabase = await createSupabaseServer()
  if (!supabase) {
    return NextResponse.json({ error: 'Auth not configured' }, { status: 500 })
  }

  const user = (await supabase.auth.getSession()).data.session?.user ?? null
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let body: {
    message?: string
    agentId?: string
    newSession?: boolean
    inputVariables?: Record<string, string>
  }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  if (!body.message?.trim()) {
    return NextResponse.json({ error: 'Message is required' }, { status: 400 })
  }

  // The user's OWN sub-account, if any. Never created here; a row that points
  // at the shared platform location does not count as their own.
  const account = await getOwnCrmAccount(user.id)
  const sharedLocationId = (process.env.CRM_AGENT_STUDIO_LOCATION_ID || '').trim()
  // The platform's own agent + location are a fallback for the owner/an admin
  // only; a customer without their own sub-account gets the plan message.
  const privilegedCaller = await isOwnerOrAdmin(user.id)
  const defaultAgentId = (account?.default_agent_id || (privilegedCaller ? process.env.CRM_AGENT_STUDIO_AGENT_ID : '') || '').trim()
  const locationId = account?.location_id || (privilegedCaller ? sharedLocationId : '')
  if (!defaultAgentId || !locationId) {
    return NextResponse.json({ error: CRM_PLAN_REQUIRED_MESSAGE, planRequired: true, message: CRM_PLAN_REQUIRED_MESSAGE }, { status: 403 })
  }

  // Which agent runs. The default assistant always may. Any other agent id
  // from the request must be one listed in the user's OWN sub-account (the
  // owner / an admin may also pick from the shared platform location); an id
  // the user cannot list is refused, never run (2026-12-12).
  let agentId = defaultAgentId
  const requested = String(body.agentId || '').trim()
  if (requested && requested !== defaultAgentId && requested !== (process.env.CRM_AGENT_STUDIO_AGENT_ID || '').trim()) {
    const scope = account?.location_id || (await isOwnerOrAdmin(user.id) ? sharedLocationId : '')
    if (!scope) {
      return NextResponse.json({ error: 'That agent is not in your CRM account.' }, { status: 403 })
    }
    let listed = false
    try {
      const result = await listAgents(scope, { limit: 100 })
      listed = (result.agents || []).some((a) => a.id === requested)
    } catch (err) {
      console.error('[agent-studio/execute] agent list failed:', err instanceof Error ? err.message : err)
      return NextResponse.json({ error: 'Could not confirm that agent is in your CRM account. Try again.' }, { status: 502 })
    }
    if (!listed) {
      return NextResponse.json({ error: 'That agent is not in your CRM account.' }, { status: 403 })
    }
    agentId = requested
  } else if (requested) {
    agentId = requested
  }

  if (!agentId) {
    return NextResponse.json({ error: 'No agent available' }, { status: 404 })
  }

  // Get existing session for conversation continuity (unless new session requested)
  let executionId: string | undefined
  if (!body.newSession) {
    const existingSession = await getActiveSession(user.id, agentId)
    if (existingSession) executionId = existingSession
  }

  // Execute the agent
  const result = await executeAgent(agentId, {
    message: body.message.trim(),
    locationId,
    executionId,
    inputVariables: {
      ...body.inputVariables,
      userId: user.id,
      userEmail: user.email || '',
    },
  })

  if (result.error) {
    return NextResponse.json({
      text: result.error,
      source: 'agent-studio',
      status: 'failed',
    })
  }

  // Track session for multi-turn
  if (result.executionId) {
    await upsertSession({
      userId: user.id,
      executionId: result.executionId,
      agentId,
      locationId,
    }).catch(() => {})
  }

  // Meter the execution
  await incrementExecutionCount(user.id).catch(() => {})

  return NextResponse.json({
    text: result.text || result.output || 'Agent completed.',
    source: 'agent-studio',
    status: 'completed',
    executionId: result.executionId,
  })
}
