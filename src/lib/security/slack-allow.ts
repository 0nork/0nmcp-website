/**
 * Which Slack workspaces may make this app act. A valid Slack signature only
 * proves the request came from Slack, from ANY workspace that installed the
 * app — and the commands run tools on the platform's own keys.
 *
 * Allowed: a team id in SLACK_ALLOWED_TEAM_IDS (comma list), a team whose
 * installation row carries metadata.allowed = true, or one installed before
 * this check existed (2026-12-13). A new install stays silent until allowed.
 */
import { createSupabaseAdmin } from '@/lib/supabase/admin'

const GRANDFATHER_BEFORE = Date.parse('2026-12-13T00:00:00Z')

export async function slackTeamAllowed(teamId: string | null | undefined): Promise<boolean> {
  const id = String(teamId || '').trim()
  if (!id) return false
  const envList = (process.env.SLACK_ALLOWED_TEAM_IDS || '').split(',').map((v) => v.trim()).filter(Boolean)
  if (envList.includes(id)) return true
  const admin = createSupabaseAdmin()
  if (!admin) return false
  const { data } = await admin
    .from('slack_installations')
    .select('installed_at, is_active, metadata')
    .eq('team_id', id)
    .maybeSingle()
  if (!data || data.is_active === false) return false
  const meta = (data.metadata as Record<string, unknown> | null) || {}
  if (meta.allowed === true) return true
  const at = data.installed_at ? Date.parse(String(data.installed_at)) : NaN
  return Number.isFinite(at) && at < GRANDFATHER_BEFORE
}
