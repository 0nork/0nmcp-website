/**
 * NO CRM SUB-ACCOUNT WITHOUT THE 0n3 SNAPSHOT (Mike 2026-12-14). Same rule and setting as 0nCore
 * (onork-app lib/crm/on3-snapshot.ts): the 0n3 snapshot of template sub-account PS96ZP0Hx7zmFsm8lPI9 rides on
 * every `POST /locations/`, or nothing is created. One setting: CRM_0N3_SNAPSHOT_ID (older names read as fallbacks).
 */
export function on3SnapshotId(): string {
  const v = (process.env.CRM_0N3_SNAPSHOT_ID || process.env.CRM_SNAPSHOT_ID || process.env.CRM_BASE_SNAPSHOT_ID || '').trim()
  return /^[A-Za-z0-9]{15,30}$/.test(v) ? v : ''
}
export const NO_ON3_SNAPSHOT =
  'Not created: no CRM sub-account is made without the 0n3 snapshot, and CRM_0N3_SNAPSHOT_ID is not set.'
