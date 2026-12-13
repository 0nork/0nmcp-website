/**
 * Fire Trigger Endpoint
 * POST /api/marketplace/triggers/fire
 *
 * Internal endpoint to fire a trigger event to all subscribed CRM workflows.
 * Called by 0nMCP after tool execution or workflow completion.
 *
 * Body: { "triggerKey": "tool_executed", "locationId": "xxx", "payload": { ... } }
 */

import { NextRequest, NextResponse } from 'next/server'
import { fireTrigger } from '@/lib/marketplace'
import { cronAuthorized, safeEqual } from '@/lib/security/guards'

export async function POST(req: NextRequest) {
  try {
    // Simple API key auth for internal calls
    // Fails closed: with MARKETPLACE_INTERNAL_KEY unset nobody passes but the scheduler.
    const authHeader = req.headers.get('authorization')
    const apiKey = process.env.MARKETPLACE_INTERNAL_KEY
    if (!cronAuthorized(req) && !(apiKey && safeEqual(authHeader, `Bearer ${apiKey}`))) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { triggerKey, locationId, payload } = await req.json()

    if (!triggerKey || !locationId) {
      return NextResponse.json({ error: 'triggerKey and locationId required' }, { status: 400 })
    }

    await fireTrigger(triggerKey, locationId, payload || {})

    return NextResponse.json({ fired: true, triggerKey, locationId })
  } catch (error) {
    console.error('Trigger fire error:', error)
    return NextResponse.json({ error: 'Failed to fire trigger' }, { status: 500 })
  }
}
