// lib/resolve-source.js — Safe image source resolution for image tools (#317)

import path from 'node:path'
import { readFile, stat, realpath } from 'node:fs/promises'
import { validateImageSignature } from './resolve-image.js'
import { assertSafeDownloadUrl, assertSafeResolvedDownloadUrl, usesDefaultFetch } from './security.js'

/** Maximum size for remote (http/https) reference downloads (#546) */
const REMOTE_FETCH_MAX_BYTES = 50 * 1024 * 1024
/** Maximum redirect hops for reference downloads (#606) */
const REMOTE_MAX_REDIRECTS = 3

/** Cloud metadata / link-local hosts that must never be fetched (#546) */
const BLOCKED_REMOTE_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.com',
  'metadata.aws.cloud',
  'instance-data',
])

/**
 * Validates a remote reference image URL before download (#546, #606).
 * Delegates scheme/credential/metadata/private-network policy to the shared
 * download guard so reference URLs, provider downloads and base URLs follow one
 * policy. Private/loopback targets require an explicit opt-in (local provider).
 *
 * @param {string} ref
 * @param {{ allowPrivate?: boolean }} [options]
 * @returns {URL}
 */
async function validateRemoteImageUrl(ref, { allowPrivate = false, lookup = undefined } = {}) {
  let parsed
  try {
    parsed = new URL(ref)
  } catch {
    throw new Error(`Invalid reference image URL: "${ref}"`)
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!hostname) {
    throw new Error('Reference image URL is missing hostname')
  }
  if (hostname.startsWith('169.254.') || hostname.startsWith('fe80:') || BLOCKED_REMOTE_HOSTS.has(hostname)) {
    throw new Error(`Reference image URL is forbidden from targeting cloud metadata or link-local address "${hostname}"`)
  }
  assertSafeDownloadUrl(ref, { allowPrivate, field: 'Reference image URL' })
  await assertSafeResolvedDownloadUrl(ref, { allowPrivate, field: 'Reference image URL', lookup })
  return parsed
}

/**
 * Downloads a remote http(s) image reference with scheme/size/signature
 * validation (#546). Redirects are followed manually (max 3) and every hop is
 * re-validated, so a public URL cannot redirect into a private network (#606).
 */
async function fetchRemoteImageSource(ctx, exec, ref, options = {}) {
  const allowPrivate = Boolean(options?.allowPrivate)
  const fetchImpl = (exec && typeof exec.fetchImpl === 'function')
    ? exec.fetchImpl
    : (ctx && typeof ctx.fetchImpl === 'function' ? ctx.fetchImpl : fetch)
  const lookup = options?.lookup !== undefined
    ? options.lookup
    : (usesDefaultFetch(fetchImpl) ? undefined : false)
  await validateRemoteImageUrl(ref, { allowPrivate, lookup })
  const signal = exec?.signal || AbortSignal.timeout(30000)

  let res
  let currentUrl = ref
  for (let hop = 0; hop <= REMOTE_MAX_REDIRECTS; hop++) {
    try {
      res = await fetchImpl(currentUrl, { signal, redirect: 'manual' })
    } catch (err) {
      throw new Error(`Failed to download reference image "${ref}": ${err?.message || err}`)
    }
    if (!res) {
      throw new Error(`Reference image download failed for "${ref}"`)
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location')
      try { await res.body?.cancel?.() } catch (_) { if (_) { /* best-effort */ } /* redirect bodies are not consumed */ }
      if (!location) {
        throw new Error(`Reference image redirect without Location header for "${currentUrl}"`)
      }
      if (hop === REMOTE_MAX_REDIRECTS) {
        throw new Error(`Reference image exceeded ${REMOTE_MAX_REDIRECTS} redirects: "${ref}"`)
      }
      const next = new URL(location, currentUrl)
      await validateRemoteImageUrl(next.href, { allowPrivate, lookup })
      currentUrl = next.href
      continue
    }
    break
  }
  if (!res || !res.ok) {
    throw new Error(`Reference image download failed with HTTP ${res ? res.status : 'unknown'} for "${ref}"`)
  }
  const declaredLength = Number(res.headers?.get?.('content-length') || 0)
  if (declaredLength > REMOTE_FETCH_MAX_BYTES) {
    throw new Error(`Reference image too large (${(declaredLength / (1024 * 1024)).toFixed(1)} MB). Maximum allowed size is 50 MB.`)
  }
  const buffer = await res.arrayBuffer()
  const bytes = Buffer.from(buffer)
  if (bytes.length === 0) {
    throw new Error(`Reference image download returned empty body: "${ref}"`)
  }
  if (bytes.length > REMOTE_FETCH_MAX_BYTES) {
    throw new Error(`Reference image too large (${(bytes.length / (1024 * 1024)).toFixed(1)} MB). Maximum allowed size is 50 MB.`)
  }
  validateImageSignature(bytes, ref)
  const contentType = String(res.headers?.get?.('content-type') || '').split(';')[0].trim()
  const mediaType = /^image\/(png|jpeg|webp|gif|svg\+xml)$/i.test(contentType) ? contentType.toLowerCase() : 'image/png'
  return { bytes, mediaType }
}

/**
 * Read source image for editing: filesystem path, attachment id, data URI, or http(s) URL (#546).
 * @param {object} ctx
 * @param {object} exec
 * @param {string} ref
 * @param {{ allowPrivate?: boolean }} [options] allow loopback/private-LAN URLs (local provider only)
 */
export async function resolveSource(ctx, exec, ref, options = {}) {
  if (!ref) return undefined
  const sessionCwd = exec?.agent?.session?.header?.cwd || process.cwd()
  if (ref.startsWith('sha256:')) {
    const stored = await ctx.attachments.readImage({ attachmentId: ref, mediaType: 'image/png', bytes: 0, width: 0, height: 0 })
    const bytes = Buffer.from(stored.data || stored.bytes || [])
    validateImageSignature(bytes, ref)
    return { bytes, mediaType: stored.ref?.mediaType || 'image/png' }
  }
  if (ref.startsWith('data:')) {
    const commaIndex = ref.indexOf(',')
    if (commaIndex > 0) {
      const meta = ref.slice(0, commaIndex)
      const data = ref.slice(commaIndex + 1).trim()
      const approxBytes = Math.ceil((data.length * 3) / 4)
      if (approxBytes > 50 * 1024 * 1024) {
        throw new Error('Data URI payload too large. Maximum allowed size is 50 MB.')
      }
      const bytes = Buffer.from(data, 'base64')
      if (bytes.length > 50 * 1024 * 1024) {
        throw new Error('Decoded image data too large. Maximum allowed size is 50 MB.')
      }
      validateImageSignature(bytes, 'inline data URI')
      const mediaMatch = meta.match(/data:([^;]+)/)
      const declaredType = mediaMatch ? mediaMatch[1].toLowerCase() : 'image/png'
      // #561: the media type of a data URI is attacker-controlled — restrict it
      // to a raster allowlist. In particular image/svg+xml with active content
      // (<script>, event handlers) is rejected on this path (#374, #414).
      if (/svg/i.test(declaredType)) {
        throw new Error('SVG payloads are not accepted as inline data URI image sources (active content risk)')
      }
      const DATA_URI_MEDIA_ALLOWLIST = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
      const safeMediaType = DATA_URI_MEDIA_ALLOWLIST.has(declaredType)
        ? declaredType
        : (/^image\//.test(declaredType) ? 'image/png' : (() => { throw new Error(`Unsupported data URI media type "${declaredType}"`) })())
      return { bytes, mediaType: safeMediaType }
    }
    throw new Error('Malformed data URI')
  }
  if (/^https?:\/\//i.test(ref)) {
    return await fetchRemoteImageSource(ctx, exec, ref, options)
  }
  // #546: explicit rejection for other URI schemes (ftp:, file:, gopher:, ...) —
  // single-letter Windows drive prefixes ("C:\...") are not URI schemes.
  const schemeMatch = ref.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/)
  if (schemeMatch && schemeMatch[1].length > 1) {
    throw new Error(`Source scheme "${schemeMatch[1]}:" is not supported. Only http: and https: URLs, data URIs, sha256: attachment ids and workspace paths are allowed.`)
  }

  const root = path.resolve(sessionCwd)
  const target = path.resolve(root, ref)
  const rel = path.relative(root, target)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Access denied: path "${ref}" is outside allowed workspace directory "${root}"`)
  }

  const realRoot = await realpath(root).catch(() => root)
  const realTarget = await realpath(target).catch(() => null)
  if (!realTarget) {
    throw new Error(`Source image not found: ${ref}`)
  }
  const relReal = path.relative(realRoot, realTarget)
  if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
    throw new Error(`Access denied: path "${ref}" points outside allowed workspace directory "${realRoot}"`)
  }

  const fileStat = await stat(realTarget).catch(() => null)
  if (!fileStat) {
    throw new Error(`Source image not found: ${ref}`)
  }
  if (!fileStat.isFile()) {
    throw new Error(`Target is not a regular file: ${ref}`)
  }
  if (fileStat.size === 0) {
    throw new Error(`Image file is empty (0 bytes): ${ref}`)
  }
  if (fileStat.size > 50 * 1024 * 1024) {
    throw new Error(`Source image too large (${(fileStat.size / (1024 * 1024)).toFixed(1)} MB). Maximum allowed size is 50 MB.`)
  }

  const bytes = await readFile(realTarget)
  validateImageSignature(bytes, ref)
  const ext = path.extname(target).toLowerCase()
  const mediaType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
    : ext === '.webp' ? 'image/webp'
    : ext === '.gif' ? 'image/gif'
    : ext === '.svg' ? 'image/svg+xml'
    : 'image/png'
  return { bytes, mediaType }
}
