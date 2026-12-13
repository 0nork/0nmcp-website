/**
 * Safe output helpers (2026-12-13).
 *
 * jsonLd(): JSON for a <script type="application/ld+json"> block. Plain
 * JSON.stringify leaves "</script>" intact, so any stored text (a forum title,
 * a blog body) could close the block and run as page script. Escaping < > & and
 * the two JS line separators keeps the output valid JSON that cannot leave the
 * script element.
 */
export function jsonLd(value: unknown, replacer?: (this: unknown, key: string, value: unknown) => unknown, space?: string | number): string {
  return (JSON.stringify(value, replacer as never, space) ?? 'null')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

/** HTML-escape text for element content or a quoted attribute. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * A link target that cannot run script: http(s), mailto, tel, or a path on this
 * site. Anything else (javascript:, data:, vbscript:, ...) becomes '#'.
 * Pass the raw or HTML-escaped URL; the result is safe inside a quoted href
 * only after escapeHtml (callers that already escaped the text can use it as-is).
 */
export function safeHref(url: string): string {
  const u = String(url || '').trim()
  const decoded = u.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"')
  // Strip whitespace/control chars browsers ignore inside a scheme ("java\tscript:")
  const probe = decoded.replace(/[\u0000- \u007f-\u009f]/g, '').toLowerCase()
  if (/^(https?:|mailto:|tel:)/.test(probe)) return u
  if (/^[a-z][a-z0-9+.-]*:/.test(probe)) return '#'
  return u
}

/** Inverse of escapeHtml for the five entities it writes (to re-check an already-escaped URL). */
export function unescapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}
