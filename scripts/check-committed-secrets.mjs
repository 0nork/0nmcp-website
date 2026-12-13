#!/usr/bin/env node
// ============================================================
// No credentials in source.
//
// Fails (exit 1) when any tracked file contains a credential-shaped string.
// Credentials belong in Vercel env vars; code reads process.env.<NAME>.
//
// Runs in the deploy Action before install and build, so a commit carrying one
// does not reach production. Run locally before pushing:
//
//   node scripts/check-committed-secrets.mjs            # every tracked file
//   node scripts/check-committed-secrets.mjs <path>...  # just these files
//
// A finding prints file:line, the kind, and the first 8 hex of the match's
// sha256 — never the match itself — so the output is safe in any log.
// ============================================================

import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

const RULES = [
  // CRM private integration token
  { kind: 'crm-pit', re: /pit-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g },
  // Stripe live secret / restricted key (a bare `sk_live_` prefix in a placeholder is fine)
  { kind: 'stripe-live-secret', re: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}/g },
  // Vercel encrypted-env envelope stored as a value (a bare prefix in a detector is fine)
  { kind: 'vercel-env-envelope', re: /eyJ2Ijoidj[A-Za-z0-9+/=_-]{40,}/g },
  // Standard-webhooks signing secret (Supabase auth hooks, Svix, Resend): v1,whsec_<base64>
  { kind: 'webhook-signing-secret', re: /\bwhsec_[A-Za-z0-9+/=]{24,}/g },
  // Supabase secret API key
  { kind: 'supabase-secret-key', re: /\bsb_secret_[A-Za-z0-9_-]{20,}/g },
  // Supabase service_role JWT (the anon JWT is public by design and is not flagged)
  { kind: 'supabase-service-role-jwt', re: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{20,}/g, test: isServiceRoleJwt },
]

function isServiceRoleJwt(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
    return payload && payload.role === 'service_role'
  } catch {
    return false
  }
}

const MAX_BYTES = 5 * 1024 * 1024

function trackedFiles() {
  const out = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return out.split('\0').filter(Boolean)
}

function h8(s) {
  return createHash('sha256').update(s).digest('hex').slice(0, 8)
}

const files = process.argv.length > 2 ? process.argv.slice(2) : trackedFiles()
const findings = []
let scanned = 0

for (const file of files) {
  let buf
  try {
    const st = lstatSync(file)
    if (!st.isFile() || st.size > MAX_BYTES) continue
    buf = readFileSync(file)
  } catch {
    continue // deleted in the working tree, or unreadable
  }
  if (buf.subarray(0, 8000).includes(0)) continue // binary
  scanned++
  const lines = buf.toString('utf8').split('\n')
  for (let i = 0; i < lines.length; i++) {
    for (const { kind, re, test } of RULES) {
      for (const m of lines[i].matchAll(re)) {
        if (test && !test(m[0])) continue
        findings.push({ file, line: i + 1, kind, hash: h8(m[0]) })
      }
    }
  }
}

if (findings.length === 0) {
  console.log(`[check-committed-secrets] OK — ${scanned} files scanned, no credential-shaped strings.`)
  process.exit(0)
}

const inActions = process.env.GITHUB_ACTIONS === 'true'
for (const f of findings) {
  const msg = `${f.kind} (sha256 ${f.hash}) — move the value to a Vercel env var and read process.env instead`
  console.log(inActions ? `::error file=${f.file},line=${f.line}::${msg}` : `${f.file}:${f.line}: ${msg}`)
}
console.log(`[check-committed-secrets] FAIL — ${findings.length} credential-shaped string(s) in ${new Set(findings.map(f => f.file)).size} file(s).`)
process.exit(1)
