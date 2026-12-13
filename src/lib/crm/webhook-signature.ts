/**
 * Copied from onork-app lib/crm/webhook-signature.ts (2026-12-13) — keep the two key lists in step.
 * THE ONE PLACE THIS APP VERIFIES THAT A REQUEST CAME FROM THE CRM.
 *
 * Scheme (the CRM's marketplace docs, "Webhook Integration Guide", re-read
 * 2026-12-12): every webhook carries a signature header (CRM_SIGNATURE_HEADER) holding a
 * base64 Ed25519 signature of the RAW request body, made with the CRM's
 * private key. We verify it with the CRM's PUBLISHED public key. There is no
 * shared secret anywhere in this scheme — any route that checks an HMAC under
 * `CRM_MARKETPLACE_SHARED_SECRET` against this header is checking an invented
 * protocol, and either refuses every genuine event or (secret unset) accepts
 * every forged one.
 *
 * KEY ROTATION — 2026-12-21 07:30 UTC.
 *   Before that instant the CRM signs with the CURRENT key; from it, ONLY the
 *   NEW key. "If your integration only knows the current key, it will reject
 *   every webhook after the rotation." So both are accepted until the rotation
 *   is confirmed on real traffic, and then the retiring key is deleted from
 *   this list — by a person, after looking, not by a date check in code: a
 *   vendor rotation that slips a day would turn an automatic expiry into an
 *   outage that nobody chose.
 *
 *   `verifyCrmSignature` reports WHICH key verified (`keyId`), and every
 *   receiver RECORDS it — the webhook receiver in
 *   webhook_events_queue.signature_key_id (lasting), all three routes in a
 *   `[crm-signature] verified …` log line (Vercel keeps those one day). The
 *   retiring key comes out when this query, run after 2026-12-21 07:30 UTC,
 *   shows ONLY `signs-from-2026-12-21`:
 *
 *     select signature_key_id, count(*) from webhook_events_queue
 *      where source = 'crm' and created_at > '2026-12-21 07:30+00' group by 1;
 *
 *   scripts/test/crm-webhook-signature.test.ts goes red after 2026-12-28 while
 *   the retiring entry is still here, so the decision cannot be forgotten —
 *   without a runtime expiry that could turn a slipped rotation into an outage.
 *
 * WHY THE KEYS ARE INLINED, NOT ENV VARS.
 *   They are public and they are the CRM's, not ours. An env var is one more
 *   thing that can be double-wrapped on Vercel (`eyJ2Ijoidj…`) and silently
 *   fail every verification. And one list means one place to rotate — the
 *   custom-action route previously carried its own copy with only the retiring
 *   key, which is exactly how a rotation gets half-applied.
 *
 * The legacy RSA header (`X-WH-Signature`) is NOT accepted: it was retired
 * 2026-09-01 and the current guide does not mention it. The guide's rule is
 * the rule here: missing header, or no key verifies → reject.
 */
import crypto from 'node:crypto'

/** Header name is lowercase because Headers.get is case-insensitive anyway. */
export const CRM_SIGNATURE_HEADER = 'x-ghl-signature'

export interface CrmSigningKey {
  /** Stable label reported on success, so logs say which key is in use. */
  id: string
  /** SPKI DER, base64 — the body of the published PEM. */
  spkiBase64: string
  note: string
}

/**
 * EVERY published CRM webhook signing key. The only list. Add the next key
 * here; never paste a PEM into a route.
 */
export const CRM_WEBHOOK_SIGNING_KEYS: readonly CrmSigningKey[] = [
  {
    id: 'signs-from-2026-12-21',
    spkiBase64: 'MCowBQYDK2VwAyEAzhX2Zu2n99HuGVhwjXS13e9gkypdaI/p6YN8XLpFLOY=',
    note: 'New key. The CRM signs ONLY with this from 2026-12-21 07:30 UTC.',
  },
  {
    id: 'signs-until-2026-12-21',
    spkiBase64: 'MCowBQYDK2VwAyEAi2HR1srL4o18O8BRa7gVJY7G7bupbN3H9AwJrHCDiOg=',
    note: 'Retiring key. Delete this entry once real events verify with the new key after 2026-12-21 07:30 UTC.',
  },
]

export function spkiToPem(spkiBase64: string): string {
  return `-----BEGIN PUBLIC KEY-----\n${spkiBase64}\n-----END PUBLIC KEY-----`
}

/** A verification key in the shape `verifyCrmSignature` needs. Exported for tests. */
export interface VerifyKey {
  id: string
  key: crypto.KeyObject
}

function toVerifyKeys(list: readonly CrmSigningKey[]): VerifyKey[] {
  return list.map((k) => ({ id: k.id, key: crypto.createPublicKey(spkiToPem(k.spkiBase64)) }))
}

/**
 * Parsed once at module load. A malformed entry throws here, at import, which
 * the unit test catches — far better than a per-request try/catch that turns a
 * typo into "every webhook is forged".
 */
const PUBLISHED_KEYS: readonly VerifyKey[] = toVerifyKeys(CRM_WEBHOOK_SIGNING_KEYS)

/**
 * The keys the routes verify against. Always PUBLISHED_KEYS in a deployment.
 * Route tests swap in a generated key through `__useCrmKeysForTest`, because
 * without it no test can send a request that SHOULD be accepted — and a suite
 * that only proves refusals cannot catch a route that refuses everything.
 */
let activeKeys: readonly VerifyKey[] = PUBLISHED_KEYS

/** Test-only seam. Throws unless NODE_ENV is 'test', so it is dead on Vercel. */
export function __useCrmKeysForTest(keys: readonly VerifyKey[] | null): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('__useCrmKeysForTest is test-only (NODE_ENV=test)')
  activeKeys = keys ?? PUBLISHED_KEYS
}

export type CrmSignatureFailure = 'unsigned' | 'malformed-signature' | 'bad-signature'

export type CrmSignatureResult =
  | { ok: true; keyId: string }
  | { ok: false; reason: CrmSignatureFailure; detail: string }

/** An Ed25519 signature is exactly 64 bytes: 88 base64 characters with padding. */
const ED25519_SIG_BYTES = 64
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * Verify a CRM signature over the exact bytes that arrived.
 *
 * Pass the RAW body — `await req.arrayBuffer()` (preferred, byte-exact) or
 * `await req.text()`. Never `JSON.stringify(await req.json())`: re-serialising
 * changes whitespace and key order, and the signature is over the original
 * bytes, so a genuine event would fail.
 */
export function verifyCrmSignature(
  rawBody: string | Uint8Array,
  signature: string | null | undefined,
  keys: readonly VerifyKey[] = activeKeys,
): CrmSignatureResult {
  const sig = (signature ?? '').trim()
  if (!sig || sig === 'N/A') {
    return { ok: false, reason: 'unsigned', detail: `no ${CRM_SIGNATURE_HEADER} header (or the CRM sent N/A)` }
  }

  if (!BASE64.test(sig)) {
    return { ok: false, reason: 'malformed-signature', detail: `${CRM_SIGNATURE_HEADER} is not base64` }
  }
  const sigBytes = Buffer.from(sig, 'base64')
  if (sigBytes.length !== ED25519_SIG_BYTES) {
    return {
      ok: false,
      reason: 'malformed-signature',
      detail: `${CRM_SIGNATURE_HEADER} decodes to ${sigBytes.length} bytes; an Ed25519 signature is ${ED25519_SIG_BYTES}`,
    }
  }

  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody

  for (const k of keys) {
    try {
      if (crypto.verify(null, body, k.key, sigBytes)) return { ok: true, keyId: k.id }
    } catch {
      // A key that cannot verify at all is the same as one that says no.
    }
  }

  return {
    ok: false,
    reason: 'bad-signature',
    detail: `signature does not verify against any of the ${keys.length} published CRM keys — the body was altered, or the CRM did not sign it`,
  }
}

/** Read the header and verify. The common case for a route. */
export function verifyCrmRequest(
  headers: Headers,
  rawBody: string | Uint8Array,
  keys: readonly VerifyKey[] = activeKeys,
): CrmSignatureResult {
  return verifyCrmSignature(rawBody, headers.get(CRM_SIGNATURE_HEADER), keys)
}

/**
 * What arrived on a refused request — header NAMES and signature-shaped header
 * LENGTHS only, never a value. Enough to tell "the CRM changed scheme" from
 * "someone is probing" without logging anything that belongs to the sender.
 */
export function describeRefusal(headers: Headers, bodyBytes: number): string {
  const names = [...headers.keys()].sort().join(',')
  const sigHeaders = [...headers.entries()]
    .filter(([k]) => /sign|hmac|hub|hash|token|auth/i.test(k))
    .map(([k, v]) => `${k}:len=${v.length}`)
    .join(' ')
  return `bodyBytes=${bodyBytes} | sigHeaders=[${sigHeaders || 'none'}] | allHeaders=[${names}]`
}

/** For tests: build verify keys from arbitrary SPKI entries. */
export function verifyKeysFrom(list: readonly CrmSigningKey[]): VerifyKey[] {
  return toVerifyKeys(list)
}
