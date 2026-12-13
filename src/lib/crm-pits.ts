/**
 * CRM private integration tokens — SERVER ONLY.
 *
 * Values come from the deployment environment only, never from source.
 * Rotating a token is an env-var change on Vercel and a redeploy; no code edit.
 * A missing variable throws an error that names it, so a misconfigured deploy
 * fails visibly instead of calling the CRM with a stale or empty token.
 */

if (typeof window !== 'undefined') {
  throw new Error('crm-pits is server-only and must never reach the browser.')
}

export type CrmPitEnv = 'CRM_PIT' | 'CRM_SPA_PIT' | 'CRM_API_KEY'

/** Static property reads (not process.env[name]) so the bundler can see every variable. */
function read(name: CrmPitEnv): string | undefined {
  switch (name) {
    case 'CRM_PIT':
      return process.env.CRM_PIT // 0nCore house location
    case 'CRM_SPA_PIT':
      return process.env.CRM_SPA_PIT // The Spa In Ligonier
    case 'CRM_API_KEY':
      return process.env.CRM_API_KEY // agency key
  }
}

/** The token in the named env var. Throws `<NAME> is not set` when it is empty. */
export function requireCrmPit(name: CrmPitEnv): string {
  const value = read(name)?.trim()
  if (!value) throw new Error(`${name} is not set`)
  return value
}

/** The env var holding a location's dedicated token, or null if it has none. */
function locationPitEnv(locationId: unknown): CrmPitEnv | null {
  switch (locationId) {
    case 'F76MNKOMQCMruMrumtdf':
      return 'CRM_SPA_PIT'
    case 'nphConTwfHcVE1oA0uep':
      return 'CRM_PIT'
    default:
      return null
  }
}

/** Whether a location has a dedicated token. Reads no env var. */
export function hasLocationPit(locationId: unknown): boolean {
  return locationPitEnv(locationId) !== null
}

/**
 * The dedicated token for a location, or null for a location without one.
 * Throws when the location has one but its env var is not set.
 */
export function locationPit(locationId: unknown): string | null {
  const name = locationPitEnv(locationId)
  return name ? requireCrmPit(name) : null
}
