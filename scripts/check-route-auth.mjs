#!/usr/bin/env node
/**
 * Deploy guard: server sign-in must be verified (2026-12-12).
 *
 * A Supabase server client made straight from '@supabase/ssr' answers
 * getSession() with whatever the auth cookie says, unverified. Every server
 * client must come from lib/supabase/verify-session.ts (directly, or through
 * lib/supabase/server.ts), whose getSession() asks the auth server.
 *
 * Fails (exit 1) when any source file other than the two allowed ones imports
 * from '@supabase/ssr' — the browser client file is allowed because a browser
 * client runs in the visitor's own browser, where the cookie is theirs.
 *
 * Run: node scripts/check-route-auth.mjs
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = process.cwd()
const SCAN = ['app', 'lib', 'components', 'middleware.ts', 'src']
const SKIP = new Set(['node_modules', '.next', '.vercel', '.git', '.claude', 'out', 'dist'])
const ALLOWED = new Set([
  'lib/supabase/verify-session.ts',   // the one server factory
  'lib/supabase/client.ts',           // browser client only
  'src/lib/supabase/verify-session.ts',
  'src/lib/supabase/client.ts',
])
const EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/
const SSR_IMPORT = /from\s+['"]@supabase\/ssr['"]|require\(\s*['"]@supabase\/ssr['"]\s*\)|import\(\s*['"]@supabase\/ssr['"]\s*\)/

function* walk(p) {
  let st
  try { st = statSync(p) } catch { return }
  if (st.isDirectory()) {
    for (const name of readdirSync(p)) if (!SKIP.has(name)) yield* walk(join(p, name))
  } else if (EXT.test(p)) yield p
}

const bad = []
for (const top of SCAN) {
  for (const file of walk(join(ROOT, top))) {
    const rel = relative(ROOT, file).split('\\').join('/')
    if (ALLOWED.has(rel)) continue
    const src = readFileSync(file, 'utf8')
    if (!SSR_IMPORT.test(src)) continue
    // A file that only makes a BROWSER client ('use client' + createBrowserClient) is fine.
    const browserOnly = /createBrowserClient/.test(src) && !/createServerClient/.test(src)
    if (browserOnly) continue
    bad.push(rel)
  }
}

if (bad.length) {
  console.error('\nServer sign-in must be verified. These files make a Supabase server client')
  console.error("straight from '@supabase/ssr', whose getSession() trusts the cookie:\n")
  for (const f of bad) console.error('  - ' + f)
  console.error("\nImport createServerClient from '@/lib/supabase/verify-session' instead")
  console.error("(or use createClient from '@/lib/supabase/server').\n")
  process.exit(1)
}
console.log('route-auth: every server Supabase client is verified.')
