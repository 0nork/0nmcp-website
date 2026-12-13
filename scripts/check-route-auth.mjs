#!/usr/bin/env node
/**
 * Deploy guard: every API route says who may call it, and checks it (2026-12-12).
 *
 * Fails the deploy (exit 1) when:
 *   1. a source file makes a Supabase SERVER client straight from '@supabase/ssr'
 *      (its getSession() trusts the cookie). Server clients come from
 *      verify-session.ts, whose getSession() asks the auth server.
 *   2. an API route file is not listed in security/routes.json. A new route
 *      cannot ship until someone writes down who may call it.
 *   3. a route listed as anything but "public" contains none of the markers that
 *      prove a check happens (session read, signature check, secret compare...).
 *   4. a "public" route has no written reason.
 *
 * security/routes.json:
 *   {
 *     "markers": { "user": ["getSession\\(", "requireUser\\("], ... },   // optional overrides
 *     "routes": {
 *       "app/api/contacts/route.ts": { "access": "user", "why": "a person's own contacts" },
 *       "app/api/health/route.ts":   { "access": "public", "why": "uptime probe, returns {ok:true} only" }
 *     }
 *   }
 * access ∈ user | admin | signed-webhook | cron-secret | service-token | public
 *
 * Run: node scripts/check-route-auth.mjs
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = process.cwd()
const SKIP = new Set(['node_modules', '.next', '.vercel', '.git', '.claude'])
// Build output folders are skipped only at the repo root: a route folder may be
// called "build" (app/api/console/wizard/build) and must still be checked.
const SKIP_AT_ROOT = new Set(['out', 'dist', 'build', 'coverage'])
const EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/
const ROUTE = /(^|\/)app\/api\/.*\/?route\.(ts|js|tsx|jsx|mjs)$|(^|\/)pages\/api\/.*\.(ts|js)$/
const SSR_IMPORT = /from\s+['"]@supabase\/ssr['"]|require\(\s*['"]@supabase\/ssr['"]\s*\)|import\(\s*['"]@supabase\/ssr['"]\s*\)/
const SSR_ALLOWED = /(^|\/)lib\/supabase\/(verify-session|client)\.(ts|js)$|^scripts\/check-route-auth\.mjs$/

// What counts as "this file checks something". Deliberately broad per kind —
// the inventory is the contract, the markers catch a route that forgot it.
const DEFAULT_MARKERS = {
  user: ['auth\\.getSession\\(', 'auth\\.getUser\\(', 'getClaims\\(', 'requireUser', 'requireAuth', 'getAuthedUser', 'getCurrentUser', 'withAuth', 'authenticate', 'verifyBearerToken', 'verifySkillToken', 'resolveUser', 'getUserFrom', 'sessionUser', 'requireSession'],
  admin: ['requireAdmin', 'isAdmin', 'isOwnerOrAdmin', 'adminGate', 'admin-gate', 'ADMIN_EMAILS', 'requireOwner', 'is_admin'],
  'signed-webhook': ['verify[A-Za-z]*Signature', 'constructEvent', 'timingSafeEqual', 'createHmac', 'ed25519', 'Ed25519', 'crypto\\.subtle\\.verify', 'verifyWebhook'],
  'cron-secret': ['CRON_SECRET', 'requireCron', 'verifyCron', 'isAuthorizedCron'],
  'service-token': ['timingSafeEqual', 'INTERNAL_SECRET', 'SERVICE_TOKEN', 'x-0n3-internal', 'verifyServiceToken', 'requireServiceToken', 'API_KEY', 'apiKey', 'verifyApiKey'],
}

function* walk(p, depth = 0) {
  let st
  try { st = statSync(p) } catch { return }
  if (st.isDirectory()) {
    for (const name of readdirSync(p)) {
      if (SKIP.has(name) || (depth === 0 && SKIP_AT_ROOT.has(name))) continue
      yield* walk(join(p, name), depth + 1)
    }
  } else if (EXT.test(p)) yield p
}

const problems = []
const files = [...walk(ROOT)].map((f) => relative(ROOT, f).split('\\').join('/'))

// 1. verified server clients only
for (const rel of files) {
  if (SSR_ALLOWED.test(rel)) continue
  const src = readFileSync(join(ROOT, rel), 'utf8')
  if (!SSR_IMPORT.test(src)) continue
  if (/createBrowserClient/.test(src) && !/createServerClient/.test(src)) continue
  problems.push(`${rel}: makes a Supabase server client from '@supabase/ssr' — import it from lib/supabase/verify-session instead`)
}

// 2–4. route inventory
const invPath = join(ROOT, 'security/routes.json')
if (!existsSync(invPath)) {
  problems.push('security/routes.json is missing — every API route must be listed with who may call it')
} else {
  const inv = JSON.parse(readFileSync(invPath, 'utf8'))
  const routes = inv.routes || {}
  const markers = { ...DEFAULT_MARKERS, ...(inv.markers || {}) }
  const routeFiles = files.filter((f) => ROUTE.test(f))
  for (const rel of routeFiles) {
    const entry = routes[rel]
    if (!entry) { problems.push(`${rel}: not in security/routes.json — say who may call it`); continue }
    const access = entry.access
    if (!access) { problems.push(`${rel}: no "access" in security/routes.json`); continue }
    if (access === 'public') {
      if (!entry.why || String(entry.why).trim().length < 8) problems.push(`${rel}: public with no reason — write why anyone may call it`)
      continue
    }
    const kinds = String(access).split('|')
    const pats = kinds.flatMap((k) => markers[k] || [])
    if (!pats.length) { problems.push(`${rel}: unknown access "${access}"`); continue }
    const src = readFileSync(join(ROOT, rel), 'utf8')
    if (!pats.some((p) => new RegExp(p).test(src))) {
      problems.push(`${rel}: listed as "${access}" but the file has no check for it`)
    }
  }
  for (const rel of Object.keys(routes)) {
    if (!routeFiles.includes(rel)) problems.push(`security/routes.json lists ${rel}, which no longer exists — remove it`)
  }
}

if (problems.length) {
  console.error(`\nRoute access check failed (${problems.length}):\n`)
  for (const p of problems) console.error('  - ' + p)
  console.error('\nSee scripts/check-route-auth.mjs for the rules.\n')
  process.exit(1)
}
console.log('route-auth: every API route is listed, checked, and every server client is verified.')
