import path from 'node:path'
import { chmodSync, existsSync, realpathSync } from 'node:fs'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'

import {
  CLOUD_METADATA_IPS,
  normalizeIpLiteral,
  isLoopbackAddress,
  isPrivateLanAddress,
  isUnspecifiedAddress,
  extractHostName,
  getClientIp,
} from './net-address.js'
import {
  validateProviderBaseUrl,
  CONFIG_URL_FIELDS,
  isTruthyFlag,
  validateConfigBaseUrls,
} from './url-policy.js'

export {
  normalizeIpLiteral,
  isLoopbackAddress,
  isPrivateLanAddress,
  isUnspecifiedAddress,
  extractHostName,
  getClientIp,
  CLOUD_METADATA_IPS,
  validateProviderBaseUrl,
  CONFIG_URL_FIELDS,
  isTruthyFlag,
  validateConfigBaseUrls,
}


/**
 * Masks sensitive API keys, leaving only the prefix/suffix.
 * E.g. "sk-proj-1234567890abcdef" -> "sk-p...cdef"
 */
export function maskApiKey(key) {
  if (!key || typeof key !== 'string') return ''
  const trimmed = key.trim()
  if (!trimmed) return ''
  if (trimmed.length <= 8) return '********'
  return trimmed.slice(0, 4) + '...' + trimmed.slice(-4)
}

/**
 * Sanitizes arbitrary text, error messages, and URLs to remove authorization tokens.
 */
export function sanitizeErrorAndLogs(input) {
  if (!input) return ''
  let text = typeof input === 'string' ? input : (input.message || JSON.stringify(input))

  // Mask Bearer tokens
  text = text.replace(/Bearer\s+([a-zA-Z0-9_\-\.]{6,})/gi, (match, token) => {
    return `Bearer ${maskApiKey(token)}`
  })

  // Mask Key tokens
  text = text.replace(/Key\s+([a-zA-Z0-9_\-\.]{6,})/gi, (match, token) => {
    return `Key ${maskApiKey(token)}`
  })

  // Mask query params like ?key=... or &api_key=...
  text = text.replace(/([?&](?:api_)?key=)([^&\s]+)/gi, (match, prefix, val) => {
    return `${prefix}${maskApiKey(val)}`
  })

  // Mask raw sk-... tokens
  text = text.replace(/(sk-[a-zA-Z0-9_\-]{8,})/gi, (match, token) => {
    return maskApiKey(token)
  })

  // Mask Replicate tokens r8_...
  text = text.replace(/(r8_[a-zA-Z0-9_\-]{8,})/gi, (match, token) => {
    return maskApiKey(token)
  })

  // Mask Google Gemini API keys (starts with AIza and ~35-45 chars)
  text = text.replace(/(AIza[0-9A-Za-z\-_]{30,45})/g, (match, token) => {
    return maskApiKey(token)
  })

  return text
}

/**
 * Ensures strict 0600 file permissions on sensitive config/key files.
 */
export function enforceSecurePermissions(filePath) {
  if (!filePath || !existsSync(filePath)) return false
  try {
    chmodSync(filePath, 0o600)
    return true
  } catch (_err) {
    /* non-fatal: permission change error */
    return false
  }
}

/**
 * Helper to get header value in case-insensitive manner.
 */
function getHeader(req, name) {
  if (!req?.headers) return undefined
  const direct = req.headers[name]
  if (direct !== undefined) return Array.isArray(direct) ? direct[0] : direct
  const lower = req.headers[name.toLowerCase()]
  return Array.isArray(lower) ? lower[0] : lower
}

/**
 * Validates whether the given Host header targets loopback or private LAN authority (#474).
 */

export function hasDesktopSessionCookie(req) {
  const cookie = getHeader(req, 'cookie')
  if (typeof cookie !== 'string') return false
  return cookie.split(';').some((part) => {
    const item = part.trim()
    return item.startsWith('dsh-desktop-session=') && item.length > 'dsh-desktop-session='.length
  })
}

export function isTrustedHost(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return false
  const hostName = extractHostName(hostHeader)
  if (!hostName) return false
  return isLoopbackAddress(hostName) || isPrivateLanAddress(hostName)
}

/**
 * Verifies that an incoming HTTP request originates from and targets a trusted local or private LAN authority.
 * Guards against DNS rebinding, cross-site leaks, and unauthorized external probing.
 *
 * Rules:
 * 1. Client remote address (if present on socket) must be loopback or private LAN.
 * 2. Sec-Fetch-Site (if present) must NOT be 'cross-site'.
 * 3. Host header must be present and its hostname must be loopback or private LAN.
 * 4. Origin header (if present) must have valid http/https protocol, its hostname must be loopback/LAN,
 *    and its host authority must match the request's Host header.
 * 5. Referer header (if present) must have valid http/https protocol and its hostname must be loopback/LAN.
 */
export function isTrustedLocalRequest(req) {
  if (!req) return false

  const remote = req.socket?.remoteAddress
  if (remote && !isLoopbackAddress(remote) && !isPrivateLanAddress(remote)) {
    return false
  }

  const site = getHeader(req, 'sec-fetch-site')
  if (site === 'cross-site') {
    return false
  }

  const host = getHeader(req, 'host')
  if (!host || typeof host !== 'string') {
    return false
  }
  const hostName = extractHostName(host)
  if (!isLoopbackAddress(hostName) && !isPrivateLanAddress(hostName)) {
    return false
  }

  const isLoopbackRemote = (remote ? isLoopbackAddress(remote) : false) || (!remote && isLoopbackAddress(hostName))

  const origin = getHeader(req, 'origin')
  if (origin !== undefined) {
    if (typeof origin !== 'string' || origin === '' || origin === 'null') {
      return false
    }
    try {
      const url = new URL(origin)
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        const originHostName = url.hostname.replace(/^\[|\]$/g, '')
        if (!isLoopbackAddress(originHostName) && !isPrivateLanAddress(originHostName)) {
          return false
        }
        if (url.host.toLowerCase() !== host.toLowerCase()) {
          return false
        }
      } else if (url.protocol === 'dsh-app:' && (url.host === 'app' || url.hostname === 'app') && isLoopbackRemote) {
        // Trusted DSH Desktop Electron renderer origin (#478)
      } else {
        return false
      }
    } catch (_err) {
      return false
    }
  }

  const referer = getHeader(req, 'referer')
  if (referer !== undefined && typeof referer === 'string' && referer !== '') {
    try {
      const url = new URL(referer)
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        const refererHostName = url.hostname.replace(/^\[|\]$/g, '')
        if (!isLoopbackAddress(refererHostName) && !isPrivateLanAddress(refererHostName)) {
          return false
        }
      } else if (url.protocol === 'dsh-app:' && (url.host === 'app' || url.hostname === 'app') && isLoopbackRemote) {
        // Trusted DSH Desktop Electron renderer referer (#478)
      } else {
        return false
      }
    } catch (_err) {
      return false
    }
  }

  return true
}

/**
 * Evaluates whether an incoming HTTP request is trusted and authenticated (#474).
 *
 * Security gates:
 * 1. If DSH connection service is available (options.connection or options.ctx?.connection),
 *    requestRejection(req) is the authoritative gate for browser session authentication
 *    and trusted network access.
 *    If rejection is returned, the numeric status (e.g. 401 or 403) is returned.
 * 2. Host header, if present, must pass isTrustedHost (prevents DNS rebinding).
 * 3. Cross-site requests (sec-fetch-site: cross-site) are strictly rejected with 403.
 * 4. Origin & Referer headers (if present) must match Host or a trusted host.
 * 5. Fallback when connection service is absent (unit tests, standalone runner):
 *    - Loopback callers (127.0.0.1, ::1) are allowed.
 *    - Remote / LAN callers without connection authentication are rejected with 403 (fail closed!).
 *    - Unknown remote address (socket present but empty remoteAddress) fails closed with 403.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {{ connection?: { requestRejection?: (req: any) => number | undefined }, ctx?: any }} [options]
 * @returns {number|undefined} Rejection HTTP status code (401, 403), or undefined if allowed.
 */
/**
 * Safely extracts DSH connection service without throwing on Cordis Context proxy (#480).
 */
export function getConnection(target) {
  if (!target) return null
  if (typeof target.get === 'function') {
    try {
      const conn = target.get('connection')
      if (conn && typeof conn === 'object') return conn
    } catch (_err) { if (_err) { /* best-effort */ } /* ignore */ }
  }
  if (target.ctx && typeof target.ctx.get === 'function') {
    try {
      const conn = target.ctx.get('connection')
      if (conn && typeof conn === 'object') return conn
    } catch (_err) { if (_err) { /* best-effort */ } /* ignore */ }
  }
  try {
    if (target.connection && typeof target.connection === 'object') {
      return target.connection
    }
  } catch (_err) { if (_err) { /* best-effort */ } /* ignore */ }
  try {
    if (typeof target.requestRejection === 'function') {
      return target
    }
  } catch (_err) { if (_err) { /* best-effort */ } /* ignore */ }

  return null
}

/**
 * Wraps an async route handler with safe exception handling and JSON 500 error reporting (#480).
 * Prevents unhandled rejections from turning into silent empty 400s at the DSH webserver layer.
 */
export function safeJsonHandler(fn, ctx) {
  return async (req, res) => {
    try {
      await fn(req, res)
    } catch (err) {
      try {
        ctx?.logger?.error?.(err)
      } catch (_logErr) { if (_logErr) { /* best-effort */ } /* ignore */ }
      if (res.headersSent) {
        res.destroy()
        return
      }
      const status = Number(err?.status || err?.statusCode) || 500
      const code = err?.code || 'INTERNAL_ERROR'
      const message = String(err?.message || err || 'Internal server error')
      res.writeHead(status >= 400 && status < 600 ? status : 500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: { code, message } }))
    }
  }
}

export function getRouteRejectionStatus(req, options = {}) {
  if (!req) return 403

  const connection = getConnection(options?.connection || options?.ctx || options)
  if (connection && typeof connection.requestRejection === 'function') {
    try {
      const rejection = connection.requestRejection(req)
      if (rejection !== undefined) {
        const statusNum = typeof rejection === 'number' ? rejection : rejection?.status
        if (typeof statusNum === 'number' && Number.isInteger(statusNum) && statusNum >= 400 && statusNum < 600) {
          return statusNum
        }
        return (rejection === 401 || rejection?.status === 401) ? 401 : 403
      }
    } catch (_err) {
      // Fail closed if connection service throws (#474)
      return 403
    }
  }

  const host = getHeader(req, 'host')

  // 1. Host header must be present and trusted if provided
  if (host && !isTrustedHost(host)) {
    return 403
  }

  // 2. Strict rejection of cross-site requests
  const site = getHeader(req, 'sec-fetch-site')
  if (site === 'cross-site') {
    return 403
  }

  // 3. Origin header validation if present
  const origin = getHeader(req, 'origin')
  if (origin !== undefined) {
    if (typeof origin !== 'string' || origin === '' || origin === 'null') {
      return 403
    }
    try {
      const originUrl = new URL(origin)
      if (originUrl.protocol === 'http:' || originUrl.protocol === 'https:') {
        if (!isTrustedHost(originUrl.hostname)) {
          return 403
        }
        if (host && originUrl.host.toLowerCase() !== host.toLowerCase()) {
          return 403
        }
      } else if (originUrl.protocol === 'dsh-app:' && (originUrl.host === 'app' || originUrl.hostname === 'app')) {
        const ip = getClientIp(req)
        const hostIsLoopback = host ? isLoopbackAddress(extractHostName(host)) : false
        const isLocal = ip ? isLoopbackAddress(ip) : hostIsLoopback
        if (!isLocal) return 403
      } else {
        return 403
      }
    } catch (_err) {
      return 403
    }
  }

  // 4. Referer header validation if present
  const referer = getHeader(req, 'referer')
  if (referer !== undefined && typeof referer === 'string' && referer !== '') {
    try {
      const refUrl = new URL(referer)
      if (refUrl.protocol === 'http:' || refUrl.protocol === 'https:') {
        if (!isTrustedHost(refUrl.hostname)) {
          return 403
        }
        if (host && refUrl.host.toLowerCase() !== host.toLowerCase()) {
          return 403
        }
      } else if (refUrl.protocol === 'dsh-app:' && (refUrl.host === 'app' || refUrl.hostname === 'app')) {
        const ip = getClientIp(req)
        const hostIsLoopback = host ? isLoopbackAddress(extractHostName(host)) : false
        const isLocal = ip ? isLoopbackAddress(ip) : hostIsLoopback
        if (!isLocal) return 403
      } else {
        return 403
      }
    } catch (_err) {
      return 403
    }
  }

  // 5. Network boundary validation when connection service is absent:
  const hasSocket = Boolean(req.socket || req.connection)
  const ip = getClientIp(req)

  if (hasSocket) {
    // Fail closed on missing/unknown remoteAddress (#474)
    if (!ip) {
      return 403
    }
    // Remote / LAN callers without connection authentication are rejected (fail closed!)
    if (!isLoopbackAddress(ip)) {
      if (!connection) {
        return 403
      }
    }
  } else if (!connection) {
    // Synthetic mock request without socket: allow loopback host for unit tests
    if (host && !isLoopbackAddress(extractHostName(host))) {
      return 403
    }
  }

  if (!connection) {
    const isLocal = ip ? isLoopbackAddress(ip) : (host ? isLoopbackAddress(extractHostName(host)) : false)
    if (!isLocal) return 403
  }

  return undefined
}

/**
 * Evaluates whether an incoming HTTP write/mutation request (POST, PUT, DELETE)
 * is safe, authenticated, and protected against CSRF (#474).
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {{ connection?: { requestRejection?: (req: any) => number | undefined }, ctx?: any }} [options]
 * @returns {number|undefined} Rejection HTTP status code (401, 403), or undefined if allowed.
 */
export function getRouteWriteRejectionStatus(req, options = {}) {
  const readStatus = getRouteRejectionStatus(req, options)
  if (readStatus !== undefined) {
    return readStatus
  }

  const site = getHeader(req, 'sec-fetch-site')
  if (site && site !== 'same-origin' && site !== 'none') {
    return 403
  }

  const host = getHeader(req, 'host')
  const origin = getHeader(req, 'origin')
  const referer = getHeader(req, 'referer')
  const ip = getClientIp(req)
  const connection = getConnection(options?.connection || options?.ctx || options)

  if (origin !== undefined) {
    if (origin === 'null' || typeof origin !== 'string') return 403
    try {
      const originUrl = new URL(origin)
      if (originUrl.protocol === 'http:' || originUrl.protocol === 'https:') {
        if (host && originUrl.host.toLowerCase() !== host.toLowerCase()) return 403
      } else if (originUrl.protocol === 'dsh-app:' && (originUrl.host === 'app' || originUrl.hostname === 'app')) {
        const hostIsLoopback = host ? isLoopbackAddress(extractHostName(host)) : false
        const isLocal = ip ? isLoopbackAddress(ip) : hostIsLoopback
        if (!isLocal) return 403
      } else {
        return 403
      }
    } catch (_err) {
      return 403
    }
  } else if (referer !== undefined && typeof referer === 'string' && referer !== '') {
    try {
      const refUrl = new URL(referer)
      if (refUrl.protocol === 'http:' || refUrl.protocol === 'https:') {
        if (host && refUrl.host.toLowerCase() !== host.toLowerCase()) return 403
      } else if (refUrl.protocol === 'dsh-app:' && (refUrl.host === 'app' || refUrl.hostname === 'app')) {
        const hostIsLoopback = host ? isLoopbackAddress(extractHostName(host)) : false
        const isLocal = ip ? isLoopbackAddress(ip) : hostIsLoopback
        if (!isLocal) return 403
      } else {
        return 403
      }
    } catch (_err) {
      return 403
    }
  } else if (!(hasDesktopSessionCookie(req) && isLoopbackAddress(getClientIp(req)))) {
    // Write request without Origin/Referer: fail closed with 403 (#482)
    // Prevents CSRF and reverse proxy bypass via loopback bridge (e.g. dsh-lanmode)
    return 403
  }

  if (!connection) {
    const hasSocket = Boolean(req.socket || req.connection)
    if (hasSocket) {
      if (!ip || !isLoopbackAddress(ip)) return 403
    } else {
      if (host && !isLoopbackAddress(extractHostName(host))) return 403
    }
  }

  return undefined
}

/**
 * #560: validate a provider-returned download URL before fetching it.
 * Blocks non-http(s) schemes, embedded credentials, cloud metadata and
 * link-local targets unconditionally; loopback/private-LAN hosts are allowed
 * only when the caller explicitly opts in (e.g. local ComfyUI provider).
 *
 * @param {string} url Provider-returned download URL
 * @param {{ allowPrivate?: boolean, field?: string }} [options]
 * @returns {string} the validated absolute URL
 * @throws {Error} if the URL violates the download policy
 */
export function assertSafeDownloadUrl(url, { allowPrivate = false, field = 'provider download url' } = {}) {
  let parsed
  try {
    parsed = new URL(String(url))
  } catch {
    throw new Error(`Invalid ${field}: "${url}"`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${field} must use http: or https: protocol, got "${parsed.protocol}"`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${field} must not include embedded credentials in URL authority`)
  }
  const hostname = normalizeIpLiteral(parsed.hostname)
  if (!hostname) {
    throw new Error(`${field} is missing hostname`)
  }
  if (isUnspecifiedAddress(hostname)) {
    throw new Error(`${field} targets unspecified network address "${hostname}"`)
  }
  if (CLOUD_METADATA_IPS.has(hostname) || hostname.startsWith('169.254.') || hostname.startsWith('fe80:')) {
    throw new Error(`${field} is forbidden from targeting cloud metadata or link-local address "${hostname}"`)
  }
  if (!allowPrivate && (isLoopbackAddress(hostname) || isPrivateLanAddress(hostname))) {
    throw new Error(`${field} targets private network address "${hostname}"`)
  }
  return parsed.href
}

function assertSafeResolvedAddress(address, { allowPrivate = false, field = 'provider download url' } = {}) {
  const hostname = normalizeIpLiteral(address)
  if (!hostname) {
    throw new Error(`${field} resolved to an empty address`)
  }
  if (isUnspecifiedAddress(hostname)) {
    throw new Error(`${field} targets unspecified network address "${hostname}"`)
  }
  if (CLOUD_METADATA_IPS.has(hostname) || hostname.startsWith('169.254.') || hostname.startsWith('fe80:')) {
    throw new Error(`${field} is forbidden from targeting cloud metadata or link-local address "${hostname}"`)
  }
  if (!allowPrivate && (isLoopbackAddress(hostname) || isPrivateLanAddress(hostname))) {
    throw new Error(`${field} resolves to private network address "${hostname}"`)
  }
}

const DEFAULT_FETCH_AT_LOAD = globalThis.fetch

/** True only for the unmodified platform/guarded global fetch (not a test/embedding stub). */
export function usesDefaultFetch(fetchImpl) {
  return typeof fetchImpl === 'function' && fetchImpl === globalThis.fetch && fetchImpl === DEFAULT_FETCH_AT_LOAD
}

/**
 * #644: validates a download URL and, for hostnames, resolves DNS before the
 * request so public-looking aliases (e.g. `127.0.0.1.nip.io`) cannot reach
 * loopback/LAN/metadata endpoints. An injected `lookup` may be supplied for
 * deterministic tests/embeddings; `lookup: false` skips DNS resolution for
 * injected fetch stubs only.
 */
export async function assertSafeResolvedDownloadUrl(url, {
  allowPrivate = false,
  field = 'provider download url',
  lookup = undefined,
} = {}) {
  const safeUrl = assertSafeDownloadUrl(url, { allowPrivate, field })
  const parsed = new URL(safeUrl)
  const hostname = normalizeIpLiteral(parsed.hostname)
  if (!hostname) {
    throw new Error(`${field} is missing hostname`)
  }
  if (isIP(hostname) || lookup === false) {
    return safeUrl
  }
  const resolver = typeof lookup === 'function' ? lookup : dnsLookup
  let records
  try {
    records = await resolver(hostname, { all: true, verbatim: true })
  } catch (err) {
    throw new Error(`${field} hostname "${hostname}" could not be resolved: ${err?.message || err}`)
  }
  const list = Array.isArray(records) ? records : (records ? [records] : [])
  if (list.length === 0) {
    throw new Error(`${field} hostname "${hostname}" resolved to no addresses`)
  }
  for (const record of list) {
    const address = typeof record === 'string' ? record : record?.address
    if (!address) continue
    assertSafeResolvedAddress(address, { allowPrivate, field })
  }
  return safeUrl
}

/**
 * Both lexical containment check and realpath check (for baseDir and existing targets/ancestors)
 * are performed to prevent symlink and lexical directory traversal attacks (#409, #410, #411, #412, #420).
 *
 * @param {string} baseDir Base directory (e.g. sessionCwd or workspace root)
 * @param {string} candidatePath Relative or sub-path to resolve
 * @returns {string} Absolute resolved path guaranteed to be contained within baseDir
 * @throws {Error} if candidatePath escapes baseDir
 */
export function resolveInside(baseDir, candidatePath) {
  const root = path.resolve(baseDir || '.')
  const sub = candidatePath ? String(candidatePath).trim() : '.'
  const resolved = path.resolve(root, sub)
  const rel = path.relative(root, resolved)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path traversal denied: "${candidatePath}" escapes base directory "${root}"`)
  }

  let realRoot = root
  try {
    realRoot = realpathSync(root)
  } catch (_err) {
    // If baseDir does not exist yet on disk, lexical containment check above is sufficient
    return resolved
  }

  try {
    const realTarget = realpathSync(resolved)
    const relReal = path.relative(realRoot, realTarget)
    if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
      throw new Error(`Path traversal denied: "${candidatePath}" resolves via symlink outside "${realRoot}"`)
    }
  } catch (err) {
    if (err?.code === 'ENOENT') {
      let curr = path.dirname(resolved)
      while (curr === root || curr.startsWith(root + path.sep)) {
        try {
          const realCurr = realpathSync(curr)
          const relCurr = path.relative(realRoot, realCurr)
          if (relCurr.startsWith('..') || path.isAbsolute(relCurr)) {
            throw new Error(`Path traversal denied: ancestor in "${candidatePath}" resolves via symlink outside "${realRoot}"`)
          }
          break
        } catch (ancestorErr) {
          if (ancestorErr?.code === 'ENOENT') {
            const parent = path.dirname(curr)
            if (parent === curr) break
            curr = parent
            continue
          }
          throw ancestorErr
        }
      }
    } else {
      throw err
    }
  }

  return resolved
}

export * from './svg-sanitize.js'
