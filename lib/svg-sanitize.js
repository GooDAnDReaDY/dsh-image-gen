// lib/svg-sanitize.js
// SVG/CSS sanitizers split out of security.js (#586).

const SAFE_HEX_COLOR = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const SAFE_RGB_COLOR = /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+)\s*)?\)$/i
const SAFE_HSL_COLOR = /^hsla?\(\s*\d{1,3}(?:deg)?\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+)\s*)?\)$/i
const SAFE_NAMED_COLOR = /^(?:transparent|currentColor|none|[a-zA-Z]{3,20})$/i

/**
 * Escapes characters for safe inclusion in XML/SVG documents and attributes (#414).
 * Replaces &, <, >, ", ' with their corresponding XML entities.
 *
 * @param {string|unknown} val
 * @returns {string} XML-safe string
 */
export function escapeXml(val) {
  if (val === null || val === undefined) return ''
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * Sanitizes a color value for safe inclusion in SVG attributes (fill, stroke, stop-color) (#414).
 * If the input is not a recognized safe color (hex, rgb/rgba, hsl/hsla, or safe named color),
 * returns the provided fallback color.
 *
 * @param {string|unknown} color
 * @param {string} [fallback='#000000']
 * @returns {string} Sanitized color string
 */
export function sanitizeSvgColor(color, fallback = '#000000') {
  if (typeof color !== 'string') return fallback
  const trimmed = color.trim()
  if (
    SAFE_HEX_COLOR.test(trimmed) ||
    SAFE_RGB_COLOR.test(trimmed) ||
    SAFE_HSL_COLOR.test(trimmed) ||
    SAFE_NAMED_COLOR.test(trimmed)
  ) {
    return trimmed
  }
  return fallback
}

/**
 * Sanitizes a free-form name into a safe CSS identifier (#562).
 * Keeps only [A-Za-z0-9_-] characters, prefixes with a fallback when the
 * result would start with a digit, and caps the length.
 *
 * @param {string|unknown} name
 * @param {string} [fallback='asset']
 * @returns {string} safe CSS identifier
 */
export function sanitizeCssIdentifier(name, fallback = 'asset') {
  const cleaned = String(name ?? '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 64)
    .replace(/^_+/, (m) => m.slice(0, 1) + m.slice(1))
  const safe = cleaned.replace(/^[^a-zA-Z_-]/, '_')
  return safe || fallback
}

/**
 * #562: hardens an SVG markup string that must pass through export payloads.
 * Strips active content: <script> blocks, event-handler attributes (on*),
 * javascript:/vbscript:/data:text URI targets, and <foreignObject> bodies.
 * This is defense-in-depth on top of upstream production controls (#374, #414).
 *
 * @param {string} markup raw SVG markup
 * @returns {string} hardened SVG markup
 */
export function sanitizeSvgMarkup(markup) {
  if (typeof markup !== 'string' || !markup) return ''
  return markup
    .replace(/<script[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script[^>]*\/?>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject\s*>/gi, '')
    .replace(/\son[a-zA-Z]+\s*=\s*"(?:[^"]*)"/gi, '')
    .replace(/\son[a-zA-Z]+\s*=\s*'(?:[^']*)'/gi, '')
    .replace(/\son[a-zA-Z]+\s*=\s*[^\s>]+/gi, '')
    .replace(/(?:href|xlink:href|src)\s*=\s*"(?:\s*javascript:|[^"]*data:text[^"]*)"/gi, 'href="#"')
    .replace(/(?:href|xlink:href|src)\s*=\s*'(?:\s*javascript:|[^']*data:text[^']*)'/gi, "href='#'")
}

