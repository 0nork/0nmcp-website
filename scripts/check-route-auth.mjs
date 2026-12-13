#!/usr/bin/env node
/**
 * Deploy guard v2.1 — every way into this app says who may call it, each
 * handler checks it, and no live credential ships in the source (2026-12-13).
 *
 * Fails the deploy (exit 1) when:
 *   1. a source file makes a Supabase SERVER client straight from '@supabase/ssr'
 *      (its getSession() trusts the cookie). Server clients come from
 *      verify-session.ts, whose getSession() asks the auth server.
 *   2. a request handler file is not listed in security/routes.json. Handler files:
 *        - every route.* under an app/ folder — not only app/api: app/p/[slug],
 *          app/auth/callback, app/.well-known/..., app/widgets/[key]/embed.js ...
 *        - every file under pages/api/
 *        - every file under the top-level api/ folder (Vercel functions), except
 *          _-prefixed paths, which Vercel does not deploy
 *        - every file holding a 'use server' directive: each server action is a
 *          POST endpoint anyone can call
 *   3. a handler whose access is not "public" has no check INSIDE IT. Each exported
 *      handler (GET, POST, ... / the default export / each server action) is read
 *      on its own, with comments removed. A check in a function defined in the same
 *      file (or imported handler module) that the handler calls counts; a check in a
 *      sibling handler does not.
 *   4. a "public" handler has no reason of at least 20 characters.
 *   5. a marker list in routes.json names a marker that proves nothing
 *      (API_KEY, apiKey, authenticate, createHmac): those match env names and
 *      outbound signing, not a check on the caller.
 *   6. a tracked file holds a live credential: a JWT whose payload says
 *      role=service_role, or a literal sk_live_ / rk_live_ / pit-<uuid> / sb_secret_.
 *      Values are never printed — only the file, line and the sha256's first 8 hex.
 *
 * security/routes.json:
 *   {
 *     "markers": { "user": ["requireMember\\("] },   // per kind; REPLACES the default list for that kind
 *     "routes": {
 *       "app/api/contacts/route.ts": { "access": "user", "why": "a person's own contacts" },
 *       "app/api/items/route.ts": { "access": "admin", "why": "...",
 *          "methods": { "GET": { "access": "public", "why": "the public catalogue: names and prices only" } } },
 *       "app/actions.ts": { "access": "user", "why": "server actions behind the account page" }
 *     }
 *   }
 * access ∈ user | admin | signed-webhook | cron-secret | service-token | public, or a
 * kind this repo defines in "markers"; several joined by "|". In "methods", keys are
 * HTTP methods for routes, "default" for pages/api and api/ default exports, and the
 * function name for server actions.
 *
 * Repo-specific rules live in scripts/route-auth.local.mjs (optional): it may export
 * `externalKinds` (access kinds it proves itself) and a default function that receives
 * the inventory and pushes more problems. This file stays identical across repos.
 *
 * Run: node scripts/check-route-auth.mjs
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { join, relative, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

export const GUARD_VERSION = '2.1'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SELF = relative(ROOT, fileURLToPath(import.meta.url)).split('\\').join('/')
// Tool and build folders. Other dot-folders are walked: app/.well-known/* and
// app/api/dispatch/.0n/* are real URLs.
const SKIP = new Set(['node_modules', '.git', '.next', '.vercel', '.claude', '.turbo', '.cache', '.swc', '.yarn', '.output', '.idea', '.vscode'])
const SKIP_AT_ROOT = new Set(['out', 'dist', 'build', 'coverage'])
const EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/
const ROUTE_APP = /(^|\/)app\/(.*\/)?route\.(ts|tsx|js|jsx|mjs)$/
const ROUTE_PAGES = /(^|\/)pages\/api\/.+\.(ts|tsx|js|jsx|mjs)$/
const ROUTE_VERCEL = /^api\/(?!(?:.*\/)?_).+\.(ts|js|mjs|cjs)$/
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']
const SSR_IMPORT = /from\s+['"]@supabase\/ssr['"]|require\(\s*['"]@supabase\/ssr['"]\s*\)|import\(\s*['"]@supabase\/ssr['"]\s*\)/
const SSR_ALLOWED = /(^|\/)lib\/supabase\/(verify-session|client)\.(ts|js)$/
const MIN_PUBLIC_WHY = 20

// What counts as "this handler checks something". Matched against the handler's
// own code (comments removed) plus the same-file functions it calls.
const DEFAULT_MARKERS = {
  user: ['auth\\.getSession\\(', 'auth\\.getUser\\(', 'getClaims\\(', 'requireUser', 'requireAuth', 'getAuthedUser', 'getCurrentUser', 'withAuth', 'verifyBearerToken', 'verifySkillToken', 'resolveUser', 'getUserFrom', 'sessionUser', 'requireSession'],
  admin: ['requireAdmin', 'isAdmin', 'isOwnerOrAdmin', 'adminGate', 'admin-gate', 'ADMIN_EMAILS', 'requireOwner', 'is_admin'],
  'signed-webhook': ['verify[A-Za-z]*Signature', 'constructEvent', 'timingSafeEqual', 'ed25519', 'Ed25519', 'crypto\\.subtle\\.verify', 'verifyWebhook'],
  'cron-secret': ['CRON_SECRET', 'requireCron', 'verifyCron', 'isAuthorizedCron'],
  'service-token': ['timingSafeEqual', 'INTERNAL_SECRET', 'SERVICE_TOKEN', 'x-0n3-internal', 'verifyServiceToken', 'requireServiceToken', 'verifyApiKey'],
}
// Markers that pass for the wrong reason: GROQ_API_KEY contains API_KEY, an
// outbound signature uses createHmac, "authenticate" is a word in any sentence.
const BANNED_MARKERS = new Set(['API_KEY', 'apiKey', 'authenticate', 'createHmac', 'createHmac\\('])

// ── source reading ─────────────────────────────────────────────────────────
function* walk(p, extraSkip, depth = 0) {
  let st
  try { st = statSync(p) } catch { return }
  if (st.isDirectory()) {
    for (const name of readdirSync(p)) {
      if (SKIP.has(name) || extraSkip.has(name) || (depth === 0 && SKIP_AT_ROOT.has(name))) continue
      yield* walk(join(p, name), extraSkip, depth + 1)
    }
  } else if (EXT.test(p) && !p.endsWith('.d.ts')) yield p
}

const REGEX_PREV = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '~', '^'])
const REGEX_WORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'instanceof', 'yield', 'await'])

/**
 * Comments out, everything else in place. Returns
 *   code — the source with comments blanked (strings intact: header names are checks)
 *   mask — code with string / template / regex CONTENTS blanked too (for structure)
 * Offsets and newlines are preserved in both, so a range in one is a range in the other.
 * Strings and regex literals end at a newline: a JSX apostrophe cannot eat the file.
 */
export function lex(src) {
  const n = src.length
  const code = src.split('')
  const mask = src.split('')
  const blank = (arr, i) => { if (arr[i] !== '\n') arr[i] = ' ' }
  let i = 0
  let prev = '' // last significant char in code state
  let prev2 = '' // the one before it (so '=>' can be told from a JSX '>')
  let prevWord = ''
  const tpl = [] // template nesting: brace depth inside each ${ }
  let braceInTpl = 0
  while (i < n) {
    const c = src[i], d = src[i + 1]
    if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') { blank(code, i); blank(mask, i); i++ } continue }
    if (c === '/' && d === '*') {
      blank(code, i); blank(mask, i); blank(code, i + 1); blank(mask, i + 1); i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { blank(code, i); blank(mask, i); i++ }
      if (i < n) { blank(code, i); blank(mask, i); blank(code, i + 1); blank(mask, i + 1); i += 2 }
      continue
    }
    if (c === '"' || c === "'") {
      i++
      while (i < n && src[i] !== c && src[i] !== '\n') { if (src[i] === '\\' && src[i + 1] !== '\n') { blank(mask, i); i++ } blank(mask, i); i++ }
      i++; prev = c; prevWord = ''; continue
    }
    if (c === '`' || (c === '}' && tpl.length && braceInTpl === 0)) {
      if (c === '}') braceInTpl = tpl.pop()
      i++
      while (i < n && src[i] !== '`') {
        if (src[i] === '\\') { blank(mask, i); i++; blank(mask, i); i++; continue }
        if (src[i] === '$' && src[i + 1] === '{') { tpl.push(braceInTpl); braceInTpl = 0; i += 2; break }
        blank(mask, i); i++
      }
      if (src[i] === '`') { i++; prev = '`'; prevWord = '' }
      else if (tpl.length && src[i - 1] === '{' && src[i - 2] === '$') { prev = '{'; prevWord = '' }
      continue
    }
    if (c === '/') {
      const isRegex = !prev || REGEX_PREV.has(prev) || REGEX_WORDS.has(prevWord) || (prev === '>' && prev2 === '=')
      if (isRegex) {
        let j = i + 1, inClass = false, ok = false
        while (j < n && src[j] !== '\n') {
          if (src[j] === '\\') { j += 2; continue }
          if (src[j] === '[') inClass = true
          else if (src[j] === ']') inClass = false
          else if (src[j] === '/' && !inClass) { ok = true; break }
          j++
        }
        if (ok) {
          for (let k = i + 1; k < j; k++) blank(mask, k)
          i = j + 1
          while (i < n && /[a-z]/i.test(src[i])) i++
          prev = '/'; prevWord = ''; continue
        }
      }
    }
    if (c === '{' && tpl.length) braceInTpl++
    else if (c === '}' && tpl.length) braceInTpl--
    if (/[A-Za-z_$0-9]/.test(c)) {
      let j = i
      while (j < n && /[A-Za-z_$0-9]/.test(src[j])) j++
      prevWord = src.slice(i, j); prev = 'w'; i = j; continue
    }
    if (!/\s/.test(c)) { prev2 = prev; prev = c; prevWord = '' }
    i++
  }
  return { code: code.join(''), mask: mask.join('') }
}

const OPEN = { '(': ')', '[': ']', '{': '}' }
function matchClose(mask, at) {
  const want = [], n = mask.length
  for (let i = at; i < n; i++) {
    const c = mask[i]
    if (OPEN[c]) want.push(OPEN[c])
    else if (c === ')' || c === ']' || c === '}') { want.pop(); if (!want.length) return i }
  }
  return n - 1
}
// depth[i] = bracket depth at i (all kinds)
function depthMap(mask) {
  const d = new Int32Array(mask.length + 1)
  let k = 0
  for (let i = 0; i < mask.length; i++) {
    const c = mask[i]
    if (c === ')' || c === ']' || c === '}') k = Math.max(0, k - 1)
    d[i] = k
    if (c === '(' || c === '[' || c === '{') k++
  }
  d[mask.length] = k
  return d
}
const STMT_START = /^(export\b|const\b|let\b|var\b|function\b|async\s+function\b|import\b|type\b|interface\b|class\b|enum\b|declare\b|module\.exports\b|exports\.|if\b|for\b|while\b|try\b|switch\b|return\b)/
const CONTINUES = /(=>|[=(,+\-*/&|?:.]|\b(?:new|await|typeof|in|of|instanceof|return)\s*)$/
function stmtEnd(mask, depth, from) {
  const n = mask.length
  for (let i = from; i < n; i++) {
    if (depth[i] !== 0) continue
    const c = mask[i]
    if (c === ';') return i
    if (c === '\n') {
      let j = i + 1
      while (j < n && /\s/.test(mask[j])) j++
      if (j >= n) return i
      if (depth[j] !== 0) continue
      if (CONTINUES.test(mask.slice(Math.max(0, i - 40), i).trimEnd())) continue
      if (STMT_START.test(mask.slice(j, j + 40))) return i
    }
  }
  return n
}
function prevSig(mask, i) {
  let k = i - 1
  while (k >= 0 && /\s/.test(mask[k])) k--
  return k >= 0 ? mask[k] : ''
}
function fnBodyEnd(mask, from) {
  // from = index of '(' of the parameter list; the body is the first '{' that
  // does not open a return type ({ ok: boolean } / Promise<{...}>)
  let i = matchClose(mask, from) + 1
  const n = mask.length
  while (i < n) {
    const c = mask[i]
    if (c === '{') {
      if (!':|&<,(='.includes(prevSig(mask, i))) return matchClose(mask, i)
      i = matchClose(mask, i) + 1; continue
    }
    if (c === '(' || c === '[') { i = matchClose(mask, i) + 1; continue }
    if (c === ';') return i
    i++
  }
  return n - 1
}

/** The file's top level: declarations, exports and imports, with the ranges they cover. */
export function analyze(src) {
  const { code, mask } = lex(src)
  const depth = depthMap(mask)
  const decls = new Map() // local name -> [start, end]
  const exportsMap = new Map() // exported name -> { local?, range?, from?, imported? }
  const imports = new Map() // local name -> { from, imported }
  const reexportAll = []
  const atTop = (i) => depth[i] === 0
  const re = /(^|[;\n}])([ \t]*)(export\s+default\s+|export\s+)?(async\s+)?(function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*|\{[^}]*\})/g
  let m
  while ((m = re.exec(mask))) {
    const start = m.index + m[1].length + m[2].length
    if (!atTop(start)) continue
    const kw = m[5], nameTok = m[6], isExport = !!m[3], isDefault = m[3] && /default/.test(m[3])
    let end
    const after = m.index + m[0].length
    if (kw.startsWith('function')) end = fnBodyEnd(mask, mask.indexOf('(', after))
    else if (kw === 'class') {
      const b = mask.indexOf('{', after)
      end = b < 0 ? after : matchClose(mask, b)
    } else end = stmtEnd(mask, depth, after)
    const range = [start, end + 1]
    if (nameTok.startsWith('{')) {
      // export const { GET, POST } = handlers
      for (const part of nameTok.slice(1, -1).split(',')) {
        const nm = part.split(':').pop().split('=')[0].trim()
        if (!nm) continue
        decls.set(nm, range)
        if (isExport) exportsMap.set(nm, { local: nm, range })
      }
    } else {
      decls.set(nameTok, range)
      if (isDefault) exportsMap.set('default', { local: nameTok, range })
      else if (isExport) exportsMap.set(nameTok, { local: nameTok, range })
    }
  }
  // export default <expression>  /  export default async (req) => ...
  for (const mm of mask.matchAll(/(^|[;\n}])[ \t]*export\s+default\s+/g)) {
    const start = mm.index + mm[1].length
    if (!atTop(start) || exportsMap.has('default')) continue
    const end = stmtEnd(mask, depth, start + mm[0].length - mm[1].length)
    const expr = code.slice(start + mm[0].length - mm[1].length, end).trim().replace(/;$/, '')
    exportsMap.set('default', /^[A-Za-z_$][\w$]*$/.test(expr) ? { local: expr, range: [start, end + 1] } : { range: [start, end + 1] })
  }
  // CommonJS: module.exports = x / module.exports.X = / exports.X =
  for (const mm of mask.matchAll(/(^|[;\n}])[ \t]*(module\.exports|exports)(?:\.([A-Za-z_$][\w$]*))?\s*=(?!=)/g)) {
    const start = mm.index + mm[1].length
    if (!atTop(start)) continue
    const end = stmtEnd(mask, depth, start + mm[0].length - mm[1].length)
    const name = mm[3] && mm[3] !== 'default' ? mm[3] : 'default'
    const expr = code.slice(start + mm[0].length - mm[1].length, end).trim().replace(/;$/, '')
    if (name === 'default' && /^\{[\s\S]*\}$/.test(expr) && !/=>|function/.test(expr)) {
      for (const part of expr.slice(1, -1).split(',')) {
        const [k, v] = part.split(':').map((s) => s && s.trim())
        if (k) exportsMap.set(k, { local: v || k, range: [start, end + 1] })
      }
      continue
    }
    exportsMap.set(name, /^[A-Za-z_$][\w$]*$/.test(expr) ? { local: expr, range: [start, end + 1] } : { range: [start, end + 1] })
  }
  // export { a as GET, b } [from 'm']
  for (const mm of mask.matchAll(/(^|[;\n}])[ \t]*export\s+(type\s+)?\{([^}]*)\}(\s*from\s*['"])?/g)) {
    if (mm[2]) continue
    const start = mm.index + mm[1].length
    if (!atTop(start)) continue
    let from = null
    if (mm[4]) { const q = start + mm[0].length - mm[1].length; from = code.slice(q, code.indexOf(code[q - 1], q)) }
    for (const part of mm[3].split(',')) {
      const t = part.trim().replace(/^type\s+/, '')
      if (!t) continue
      const [a, b] = t.split(/\s+as\s+/).map((s) => s.trim())
      exportsMap.set(b || a, from ? { from, imported: a } : { local: a })
    }
  }
  for (const mm of mask.matchAll(/(^|[;\n}])[ \t]*export\s+\*\s+from\s*['"]/g)) {
    const q = mm.index + mm[0].length
    reexportAll.push(code.slice(q, code.indexOf(code[q - 1], q)))
  }
  // imports
  for (const mm of code.matchAll(/(^|[;\n])[ \t]*import\s+(type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g)) {
    if (mm[2]) continue
    const clause = mm[3], from = mm[4]
    const def = clause.match(/^([A-Za-z_$][\w$]*)\s*(,|$)/)
    if (def) imports.set(def[1], { from, imported: 'default' })
    const ns = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/)
    if (ns) imports.set(ns[1], { from, imported: '*' })
    const named = clause.match(/\{([^}]*)\}/)
    if (named) for (const part of named[1].split(',')) {
      const t = part.trim().replace(/^type\s+/, '')
      if (!t) continue
      const [a, b] = t.split(/\s+as\s+/).map((s) => s.trim())
      imports.set(b || a, { from, imported: a })
    }
  }
  return { code, mask, decls, exports: exportsMap, imports, reexportAll }
}

const IDENT = /(?<![\w$.])([A-Za-z_$][\w$]*)/g
function reachText(info, range, seen = new Set()) {
  let text = info.code.slice(range[0], range[1])
  const names = new Set([...info.mask.slice(range[0], range[1]).matchAll(IDENT)].map((x) => x[1]))
  for (const nm of names) {
    if (seen.has(nm)) continue
    const r = info.decls.get(nm)
    if (!r || (r[0] <= range[0] && r[1] >= range[1])) continue
    seen.add(nm)
    text += '\n' + reachText(info, r, seen)
  }
  return text
}

// ── module resolution for handlers defined elsewhere ───────────────────────
const RESOLVE_EXT = ['', '.ts', '.tsx', '.js', '.mjs', '.jsx', '/index.ts', '/index.js', '/route.ts']
function resolveModule(fromRel, spec) {
  let bases = []
  if (spec.startsWith('.')) bases = [join(dirname(join(ROOT, fromRel)), spec)]
  else if (spec.startsWith('@/') || spec.startsWith('~/')) bases = [join(ROOT, spec.slice(2)), join(ROOT, 'src', spec.slice(2))]
  else return null
  for (const b of bases) for (const e of RESOLVE_EXT) {
    const p = b + e
    try { if (statSync(p).isFile()) return relative(ROOT, p).split('\\').join('/') } catch { /* next */ }
  }
  return null
}
const analyzed = new Map()
function analyzeFile(rel) {
  if (!analyzed.has(rel)) analyzed.set(rel, analyze(rawOf(rel)))
  return analyzed.get(rel)
}
/** The code an exported name runs: its own text and the same-module functions it calls. */
function exportReach(rel, name, depth = 0) {
  if (depth > 4) return null
  const info = analyzeFile(rel)
  const ex = info.exports.get(name)
  if (!ex) {
    for (const spec of info.reexportAll) {
      const t = resolveModule(rel, spec)
      if (t) { const r = exportReach(t, name, depth + 1); if (r) return r }
    }
    return null
  }
  if (ex.from) { const t = resolveModule(rel, ex.from); return t ? exportReach(t, ex.imported, depth + 1) : { text: '', where: `${ex.from} (not readable)` } }
  let text = ex.range ? reachText(info, ex.range) : ''
  if (ex.local && info.decls.has(ex.local)) text += '\n' + reachText(info, info.decls.get(ex.local))
  else if (ex.local && info.imports.has(ex.local)) {
    const im = info.imports.get(ex.local)
    const t = resolveModule(rel, im.from)
    const r = t && im.imported !== '*' ? exportReach(t, im.imported, depth + 1) : null
    text += '\n' + (r ? r.text : '')
    if (!r) return { text, where: `${im.from} (not readable)` }
  }
  return { text, where: rel }
}

// ── the run ────────────────────────────────────────────────────────────────
const problems = []
const invPath = join(ROOT, 'security/routes.json')
const inv = existsSync(invPath) ? JSON.parse(readFileSync(invPath, 'utf8')) : null
// routes.json "guard": { "skipDirs": { "<folder name>": "why" }, "ssrAllowed": { "<file>": "why" } }
// Each exception carries its reason, and none may hide a folder that holds handlers.
const guardCfg = inv?.guard || {}
const extraSkip = new Set()
for (const [name, why] of Object.entries(guardCfg.skipDirs || {})) {
  if (['app', 'pages', 'api', 'src', 'lib', 'server', 'actions'].includes(name)) problems.push(`security/routes.json guard.skipDirs: "${name}" can hold request handlers — it cannot be skipped`)
  else if (!why || String(why).trim().length < MIN_PUBLIC_WHY) problems.push(`security/routes.json guard.skipDirs: "${name}" needs a reason (${MIN_PUBLIC_WHY}+ characters)`)
  else extraSkip.add(name)
}
const ssrAllowedExtra = new Set()
for (const [file, why] of Object.entries(guardCfg.ssrAllowed || {})) {
  if (!why || String(why).trim().length < MIN_PUBLIC_WHY) problems.push(`security/routes.json guard.ssrAllowed: "${file}" needs a reason (${MIN_PUBLIC_WHY}+ characters)`)
  else ssrAllowedExtra.add(file)
}
const files = [...walk(ROOT, extraSkip)].map((f) => relative(ROOT, f).split('\\').join('/')).filter((f) => f !== SELF)
const raw = new Map()
const rawOf = (rel) => { if (!raw.has(rel)) raw.set(rel, readFileSync(join(ROOT, rel), 'utf8')); return raw.get(rel) }
const lexed = new Map()
const stripped = (rel) => { if (!lexed.has(rel)) lexed.set(rel, lex(rawOf(rel))); return lexed.get(rel) }

// 1. verified server clients only
for (const rel of files) {
  if (SSR_ALLOWED.test(rel) || ssrAllowedExtra.has(rel) || !rawOf(rel).includes('@supabase/ssr')) continue
  const { code } = stripped(rel)
  if (!SSR_IMPORT.test(code)) continue
  if (/createBrowserClient/.test(code) && !/createServerClient/.test(code)) continue
  problems.push(`${rel}: makes a Supabase server client from '@supabase/ssr' — import it from lib/supabase/verify-session instead`)
}

// 2–5. handler inventory
let local = null
const localPath = join(ROOT, 'scripts/route-auth.local.mjs')
if (existsSync(localPath)) local = await import(pathToFileURL(localPath).href)
const externalKinds = new Set(local?.externalKinds || [])
let handlerCount = 0
const handlerFiles = []
if (!inv) {
  problems.push('security/routes.json is missing — every request handler must be listed with who may call it')
} else {
  const routes = inv.routes || {}
  for (const [kind, list] of Object.entries(inv.markers || {})) {
    for (const p of list) if (BANNED_MARKERS.has(p)) problems.push(`security/routes.json markers.${kind}: "${p}" proves nothing (it matches env names and unrelated code) — name the real check`)
  }
  const markers = { ...DEFAULT_MARKERS, ...(inv.markers || {}) }
  for (const k of Object.keys(markers)) markers[k] = markers[k].filter((p) => !BANNED_MARKERS.has(p)).map((p) => new RegExp(p))

  const kindOf = (rel) => ROUTE_APP.test(rel) ? 'route' : ROUTE_PAGES.test(rel) ? 'pages' : ROUTE_VERCEL.test(rel) ? 'vercel' : null
  const actions = new Map() // rel -> [{ name, range }] for inline server actions, or 'file'
  for (const rel of files) {
    if (!rawOf(rel).includes('use server')) continue
    const { code, mask } = stripped(rel)
    if (!/use server/.test(code)) continue
    if (/^\s*(['"])use server\1/.test(code)) { actions.set(rel, 'file'); continue }
    const found = []
    for (const mm of mask.matchAll(/\{\s*(['"])\s*\1/g)) {
      const lit = code.slice(mm.index, mm.index + mm[0].length + 12)
      if (!/^\{\s*(['"])use server\1/.test(lit)) continue
      const end = matchClose(mask, mm.index)
      const head = mask.slice(Math.max(0, mm.index - 300), mm.index)
      const nm = (head.match(/(?:function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)[^{]*|(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*async[^=]*=>\s*)$/) || [])
      const line = code.slice(0, mm.index).split('\n').length
      found.push({ name: nm[1] || nm[2] || `action@${line}`, range: [mm.index, end + 1] })
    }
    if (found.length) actions.set(rel, found)
  }

  const listed = new Set()
  for (const rel of files) {
    const kind = kindOf(rel)
    const act = actions.get(rel)
    if (!kind && !act) continue
    handlerFiles.push(rel)
    listed.add(rel)
    const entry = routes[rel]
    if (!entry) { problems.push(`${rel}: not in security/routes.json — say who may call it`); continue }
    if (!entry.access) { problems.push(`${rel}: no "access" in security/routes.json`); continue }

    // the handlers this file exposes
    let handlers = []
    if (kind) {
      let info
      try { info = analyzeFile(rel) } catch (e) { problems.push(`${rel}: could not be read (${e.message})`); continue }
      const names = new Set([...info.exports.keys()])
      for (const spec of info.reexportAll) { const t = resolveModule(rel, spec); if (t) for (const k of analyzeFile(t).exports.keys()) names.add(k) }
      const want = kind === 'route' ? METHODS : kind === 'pages' ? ['default'] : ['default', ...METHODS]
      for (const nm of want) if (names.has(nm)) handlers.push({ name: nm, reach: () => exportReach(rel, nm) })
    }
    if (act === 'file') {
      const info = analyzeFile(rel)
      for (const nm of info.exports.keys()) handlers.push({ name: nm, reach: () => exportReach(rel, nm) })
    } else if (act) {
      const info = analyzeFile(rel)
      for (const a of act) handlers.push({ name: a.name, reach: () => ({ text: reachText(info, a.range), where: rel }) })
    }
    if (!handlers.length) { problems.push(`${rel}: no exported handler could be read — export GET/POST/... (or a default handler) plainly, or fix the guard`); continue }

    const methods = entry.methods || {}
    for (const k of Object.keys(methods)) if (!handlers.some((h) => h.name === k)) problems.push(`${rel}: security/routes.json "methods" lists ${k}, which this file does not export — remove it`)
    for (const h of handlers) {
      handlerCount++
      const ov = methods[h.name]
      const access = String((typeof ov === 'string' ? ov : ov?.access) || entry.access)
      const why = (ov && typeof ov === 'object' && ov.why) || (ov ? '' : entry.why)
      const label = handlers.length > 1 || h.name !== 'default' ? `${rel} ${h.name}` : rel
      if (access.split('|').includes('public')) {
        if (!why || String(why).trim().length < MIN_PUBLIC_WHY) problems.push(`${label}: public with no real reason — write why anyone may call it (${MIN_PUBLIC_WHY}+ characters)`)
        continue
      }
      const kinds = access.split('|')
      if (kinds.every((k) => externalKinds.has(k))) continue
      const pats = kinds.filter((k) => !externalKinds.has(k)).flatMap((k) => markers[k] || [])
      const unknown = kinds.filter((k) => !markers[k] && !externalKinds.has(k))
      if (unknown.length) { problems.push(`${label}: unknown access "${unknown.join('|')}"`); continue }
      const r = h.reach()
      if (!r) { problems.push(`${label}: the handler could not be followed to its code`); continue }
      // CORS preflight that does nothing but answer headers needs no check
      if (h.name === 'OPTIONS' && !/\bawait\b|\.from\(|\bfetch\(/.test(r.text)) continue
      if (!pats.some((p) => p.test(r.text))) {
        problems.push(`${label}: listed as "${access}" but this handler has no check for it${r.where !== rel ? ` (followed to ${r.where})` : ''}`)
      }
    }
  }
  for (const rel of Object.keys(routes)) {
    if (!listed.has(rel)) problems.push(`security/routes.json lists ${rel}, which is not a request handler file (or no longer exists) — remove it`)
  }
}

// 6. no live credential in a tracked file
function trackedFiles() {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 })
    const list = out.split('\0').filter(Boolean)
    if (list.length) return { list, how: 'git ls-files' }
  } catch { /* no git in this build: fall back to the tree */ }
  const list = []
  const rec = (p, depth) => {
    let ents = []
    try { ents = readdirSync(p, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      if (e.name === 'node_modules' || (e.name.startsWith('.') && e.isDirectory() && e.name !== '.well-known' && e.name !== '.github')) continue
      if (depth === 0 && (SKIP_AT_ROOT.has(e.name) || e.name === '.next' || e.name === '.vercel')) continue
      const q = join(p, e.name)
      if (e.isDirectory()) rec(q, depth + 1)
      else if (!/^\.env(\.|$)/.test(e.name) || /\.(example|sample|template)$/.test(e.name)) list.push(relative(ROOT, q).split('\\').join('/'))
    }
  }
  rec(ROOT, 0)
  return { list, how: 'file tree (no git)' }
}
const SECRET_PATTERNS = [
  { kind: 'Stripe live secret key', re: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}/g },
  { kind: 'CRM private integration token', re: /\bpit-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi },
  { kind: 'Supabase secret key', re: /\bsb_secret_[0-9A-Za-z_-]{16,}/g },
]
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g
const hash8 = (s) => createHash('sha256').update(s).digest('hex').slice(0, 8)
const placeholder = (s) => new Set(s.replace(/^(sk|rk)_live_|^pit-|^sb_secret_/i, '').replace(/-/g, '')).size < 6
let scanned = 0
const { list: tracked, how: trackedHow } = trackedFiles()
for (const rel of tracked) {
  if (rel === SELF) continue
  let buf
  try { const st = statSync(join(ROOT, rel)); if (!st.isFile() || st.size > 8 * 1024 * 1024) continue; buf = readFileSync(join(ROOT, rel)) } catch { continue }
  if (buf.subarray(0, 8000).includes(0)) continue
  scanned++
  const text = buf.toString('utf8')
  const lineOf = (i) => text.slice(0, i).split('\n').length
  for (const { kind, re } of SECRET_PATTERNS) {
    for (const m of text.matchAll(re)) {
      if (placeholder(m[0])) continue
      problems.push(`${rel}:${lineOf(m.index)}: a ${kind} is committed (sha256 ${hash8(m[0])}) — move it to an env var and rotate it`)
    }
  }
  for (const m of text.matchAll(JWT)) {
    let payload = null
    try { payload = JSON.parse(Buffer.from(m[0].split('.')[1], 'base64url').toString('utf8')) } catch { continue }
    if (payload && payload.role === 'service_role') problems.push(`${rel}:${lineOf(m.index)}: a Supabase service_role key is committed (sha256 ${hash8(m[0])}) — move it to an env var and rotate the project's JWT secret`)
  }
}

// repo-specific rules
if (local?.default) {
  await local.default({ ROOT, files, handlerFiles, inv, routes: inv?.routes || {}, problems, lex, analyze, analyzeFile, exportReach, read: (rel) => readFileSync(join(ROOT, rel), 'utf8') })
}

if (problems.length) {
  console.error(`\nRoute access check v${GUARD_VERSION} failed (${problems.length}):\n`)
  for (const p of problems) console.error('  - ' + p)
  console.error('\nSee scripts/check-route-auth.mjs for the rules.\n')
  process.exit(1)
}
console.log(`route-auth v${GUARD_VERSION}: ${handlerFiles.length} handler files, ${handlerCount} handlers listed and checked; every server client verified; ${scanned} tracked files (${trackedHow}) hold no live credential.`)
