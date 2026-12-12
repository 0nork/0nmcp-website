import { NextResponse } from 'next/server'
import { createSupabaseServer } from '@/lib/supabase/server'
import { provisionUser } from '@/lib/crm-provisioning'

/**
 * POST /api/onboarding/complete
 * Atomically marks onboarding as complete for the current user.
 * Triggered from the final step of the onboarding wizard.
 * Also provisions a CRM sub-account, but only for an account on a $97+/mo plan
 * (or owner/admin) — provisionUser() checks the plan and creates nothing otherwise.
 */
export async function POST() {
  const supabase = await createSupabaseServer()
  if (!supabase) {
    return NextResponse.json({ error: 'Service unavailable' }, { status: 503 })
  }

  const user = (await supabase.auth.getSession()).data.session?.user ?? null; const authErr: { message: string } | null = null
  if (authErr || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const { error: updateErr } = await supabase
    .from('profiles')
    .update({
      onboarding_completed: true,
      onboarding_step: 6,
    })
    .eq('id', user.id)

  if (updateErr) {
    return NextResponse.json({ error: updateErr.message }, { status: 500 })
  }

  // CRM sub-account for a $97+/mo plan only — gated inside provisionUser (fire and forget)
  const { data: profile } = await supabase
    .from('profiles')
    .select('email, full_name, company')
    .eq('id', user.id)
    .maybeSingle()

  if (profile?.email) {
    provisionUser({
      userId: user.id,
      email: profile.email,
      fullName: profile.full_name || '',
      company: profile.company || '',
    }).catch(() => {}) // Don't block onboarding if provisioning fails
  }

  return NextResponse.json({ success: true })
}
