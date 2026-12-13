import { NextRequest, NextResponse } from 'next/server'
import { callAI } from '@/lib/ai-provider'
import { requireUser, rateLimit, tooMany } from '@/lib/security/guards'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/* ─── MAIN HANDLER — AI FEDERATION (routes through per-user provider) ── */

export async function POST(request: NextRequest) {
  // Signed-in only, and capped per person: every call spends the platform's AI keys.
  const { user: aiCaller, denied: aiDenied } = await requireUser()
  if (aiDenied) return aiDenied
  if (!(await rateLimit(`ai:council:${aiCaller.id}`, 60, 3600))) return tooMany()

  const { system, user } = await request.json()

  if (!system || !user) {
    return NextResponse.json({ error: 'Missing system or user prompt', text: '[error: missing prompt]' }, { status: 400 })
  }
  if (String(system).length > 8000 || String(user).length > 16000) {
    return NextResponse.json({ error: 'Prompt too long', text: '[error: prompt too long]' }, { status: 400 })
  }

  const userId: string | undefined = aiCaller.id

  const result = await callAI({ system, user, maxTokens: 1000 }, userId)

  if (result) {
    return NextResponse.json({ text: result.text, provider: result.provider })
  }

  return NextResponse.json({
    text: 'I need an AI key to generate responses. Please add an API key (Claude, GPT-4o, or Gemini) in the Console Vault under Credentials. Any one of these will power the entire Council system.',
    provider: 'none',
    fallback: true,
  })
}
