// lib/providers/json-safe.js
// Lossless JSON serialization split out of providers.js (#586).

export function toLosslessJson(val) {
  if (val === null || typeof val === 'boolean' || typeof val === 'string') return val
  if (typeof val === 'number') return Number.isFinite(val) && !Object.is(val, -0) ? val : null
  if (Array.isArray(val)) return val.map(toLosslessJson)
  if (typeof val === 'object' && val !== null) {
    const res = {}
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) {
        res[k] = toLosslessJson(v)
      }
    }
    return res
  }
  return null
}


/**
 * Diagnostic ping/connection test for a given provider.
 * Returns { ok: boolean, latencyMs: number, message: string }.
 */
