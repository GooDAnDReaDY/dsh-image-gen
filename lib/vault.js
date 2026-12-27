import path from 'node:path'
import os from 'node:os'
import { existsSync, unlinkSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { readHistory, writeHistory, withHistoryLock } from './history.js'
import { rankVaultEntries, computeDHash, rankBySimilarity } from './vault-search.js'
import { isTrustedLocalRequest, getRouteRejectionStatus, getRouteWriteRejectionStatus, getConnection, safeJsonHandler } from './security.js'

/**
 * Match image dimensions against an aspect ratio label or ratio value.
 */
export function matchAspectRatio(width, height, targetAspect) {
  if (!targetAspect || targetAspect === 'any' || targetAspect === 'all') return true
  if (!width || !height) return false
  const ratio = width / height

  switch (targetAspect) {
    case '1:1':
    case 'square':
      return Math.abs(ratio - 1.0) < 0.1
    case '16:9':
    case 'landscape':
      return Math.abs(ratio - (16 / 9)) < 0.15
    case '9:16':
    case 'portrait':
      return Math.abs(ratio - (9 / 16)) < 0.15
    case '4:3':
      return Math.abs(ratio - (4 / 3)) < 0.15
    case '3:4':
      return Math.abs(ratio - (3 / 4)) < 0.15
    case '21:9':
    case 'ultrawide':
      return Math.abs(ratio - (21 / 9)) < 0.2
    default:
      return true
  }
}

/**
 * Filter, sort, and paginate vault entries with path sanitization.
 */
export function filterVaultEntries(entries, options = {}, existsFn = existsSync) {
  const {
    q = '',
    provider = '',
    aspect = '',
    sort = 'newest',
    offset = 0,
    limit = 30,
  } = options

  const safeOffset = Math.max(0, Number.parseInt(offset, 10) || 0)
  const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 30))
  const cleanQ = String(q).trim().toLowerCase()
  const cleanProvider = String(provider).trim().toLowerCase()

  const existing = (Array.isArray(entries) ? entries : []).filter((e) => e && e.path && existsFn(e.path))

  const filtered = existing.filter((e) => {
    if (cleanProvider && String(e.provider || '').toLowerCase() !== cleanProvider) {
      return false
    }
    if (aspect && !matchAspectRatio(e.width, e.height, aspect)) {
      return false
    }
    return true
  })

  let ordered = filtered
  if (cleanQ) {
    ordered = rankVaultEntries(filtered, q) || []
  } else {
    ordered.sort((a, b) => {
      const timeA = a.createdAt ? Date.parse(a.createdAt) : 0
      const timeB = b.createdAt ? Date.parse(b.createdAt) : 0
      if (sort === 'oldest') {
        return timeA - timeB
      }
      return timeB - timeA
    })
  }

  const total = ordered.length
  const sliced = ordered.slice(safeOffset, safeOffset + safeLimit)
  const items = sliced.map(safeVaultItem)

  return {
    items,
    total,
    offset: safeOffset,
    limit: safeLimit,
    hasMore: safeOffset + safeLimit < total,
    ...(cleanQ ? { semantic: true } : {}),
  }
}

const LOCAL_PATH_VALUE = /^(?:[A-Za-z]:[\\/]|\/(?:home|mnt|tmp|var|etc|opt|root|Users|private|workspace|data)\/|~[\\/])/i
const PATHLIKE_KEY = /(?:path|root|dir|reference_image|mask_image|^image$|^source$)/i

/** Strip local path fields from history/vault/lineage responses (#686). */
export function stripPathFields(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return {}
  const safeEntry = {}
  for (const [key, value] of Object.entries(entry)) {
    if (key === 'path' || /(?:path|root|dir)$/i.test(key)) continue
    if (PATHLIKE_KEY.test(key) && typeof value === 'string' && LOCAL_PATH_VALUE.test(value)) {
      safeEntry[key] = value.split(/[\\/]/).pop()
      continue
    }
    safeEntry[key] = value
  }
  return safeEntry
}

function safeVaultItem(e) {
  const safeEntry = stripPathFields(e)
  const thumb = typeof e.thumbnailUrl === 'string' && !LOCAL_PATH_VALUE.test(e.thumbnailUrl) ? e.thumbnailUrl : ''
  return {
    id: e.id || e.attachmentId || String(e.createdAt || 'asset'),
    ...safeEntry,
    thumbnailUrl: thumb || (e.attachmentId ? `/dsh-image-gen/image?id=${encodeURIComponent(e.attachmentId)}` : ''),
    url: e.attachmentId ? `/dsh-image-gen/image?id=${encodeURIComponent(e.attachmentId)}` : '',
  }
}

/**
 * Semantic text search plus perceptual-similarity search against a history asset.
 * `similarTo` must identify an existing history/vault entry; candidate files are
 * read only from allowed recorded workspace roots / DSH_HOME and paths never leave the server.
 */
export async function searchVaultEntries(entries, options = {}, ctx = null, existsFn = existsSync) {
  const similarTo = String(options.similarTo || '').trim()
  if (!similarTo) return filterVaultEntries(entries, options, existsFn)

  const list = Array.isArray(entries) ? entries : []
  const ref = list.find((e) => e && (e.id === similarTo || e.attachmentId === similarTo))
  if (!ref) return { error: 'reference image not found' }
  const roots = [
    process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
    ...list.map((e) => e.workspaceRoot).filter(Boolean),
  ]
  const readable = (entry) => Boolean(entry && entry.path && existsFn(entry.path) && isPathContainedInRoots(entry.path, roots))

  let refBytes
  if (ref.attachmentId && ctx?.attachments?.readImage) {
    try {
      const stored = await ctx.attachments.readImage({ attachmentId: ref.attachmentId })
      refBytes = stored?.data || stored?.bytes
    } catch (err) {
      ctx?.logger?.debug?.('[dsh-image-gen] attachment read failed; trying recorded path', err?.message || err)
    }
  }
  if (!refBytes && readable(ref)) {
    try { refBytes = await readFile(ref.path) } catch (_err) { refBytes = undefined }
  }
  if (!refBytes) return { error: 'reference image unavailable' }

  let targetHash
  try { targetHash = await computeDHash(refBytes) } catch (_err) { return { error: 'reference image is not decodable' } }

  const cleanProvider = String(options.provider || '').trim().toLowerCase()
  const aspect = options.aspect || ''
  const candidates = list.filter((e) => e && e !== ref && readable(e)
    && (!cleanProvider || String(e.provider || '').toLowerCase() === cleanProvider)
    && (!aspect || matchAspectRatio(e.width, e.height, aspect))
  ).slice(0, 80)
  const hashed = []
  await Promise.all(candidates.map(async (entry) => {
    try {
      const hash = await computeDHash(await readFile(entry.path))
      hashed.push({ entry, hash })
    } catch (err) {
      ctx?.logger?.debug?.('[dsh-image-gen] similarity candidate skipped', err?.message || err)
    }
  }))

  const ranked = rankBySimilarity(hashed.map(({ entry, hash }) => ({ ...entry, hash })), targetHash)
  const safeOffset = Math.max(0, Number.parseInt(options.offset, 10) || 0)
  const safeLimit = Math.min(100, Math.max(1, Number.parseInt(options.limit, 10) || 30))
  const total = ranked.length
  const items = ranked.slice(safeOffset, safeOffset + safeLimit).map(safeVaultItem)
  return {
    items,
    total,
    offset: safeOffset,
    limit: safeLimit,
    hasMore: safeOffset + safeLimit < total,
    similar: true,
    similarTo,
  }
}

/**
 * Delete entry and associated disk files (image + sidecar json).
 */
export const MAX_VAULT_BODY_BYTES = 64 * 1024 // 64 KiB bounded limit (#306)

/**
 * Reads request body with a hard byte ceiling, aborting early with 413 if exceeded.
 */
export async function readBoundedRequestBody(req, maxBytes = MAX_VAULT_BODY_BYTES) {
  const clHeader = req?.headers && (req.headers['content-length'] || req.headers['Content-Length'])
  if (clHeader !== undefined) {
    const cl = Number(clHeader)
    if (Number.isFinite(cl) && cl > maxBytes) {
      const err = new Error(`Payload Too Large: Content-Length ${cl} exceeds maximum allowed size of ${maxBytes} bytes`)
      err.statusCode = 413
      throw err
    }
  }

  let received = 0
  const chunks = []
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    received += buf.length
    if (received > maxBytes) {
      if (typeof req.destroy === 'function') req.destroy()
      const err = new Error(`Payload Too Large: request body exceeded maximum allowed size of ${maxBytes} bytes`)
      err.statusCode = 413
      throw err
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}


function canonicalPath(value) {
  const resolved = path.resolve(value)
  try {
    return realpathSync(resolved)
  } catch (_err) {
    return resolved
  }
}

export function isPathContainedInRoots(targetPath, allowedRoots = []) {
  if (!targetPath || typeof targetPath !== 'string') return false
  const resolvedTarget = canonicalPath(targetPath)
  for (const root of allowedRoots) {
    if (!root) continue
    try {
      const resolvedRoot = canonicalPath(root)
      const rel = path.relative(resolvedRoot, resolvedTarget)
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
        return true
      }
    } catch (_err) { if (_err) { /* best-effort */ }
      /* ignore invalid root */
    }
  }
  return false
}

export async function deleteVaultEntry(id, options = {}) {
  if (!id) return { success: false, error: 'Missing entry id' }
  return await withHistoryLock(async () => {
    const entries = await readHistory()
    const idx = entries.findIndex((e) => e.id === id || e.attachmentId === id)
    if (idx === -1) {
      return { success: false, error: 'Vault entry not found' }
    }

    // #559: narrowed containment roots — deletion data comes from history.json,
    // so the process CWD and the shared temp directory must never be accepted.
    // Only DSH_HOME and explicitly trusted workspace roots are allowed.
    const baseRoots = Array.isArray(options.allowedRoots)
      ? options.allowedRoots
      : [
          process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
          options.sessionCwd,
        ].filter(Boolean)
    const recordedRoots = options.includeRecordedWorkspaceRoots
      ? entries
          .map((e) => (typeof e?.workspaceRoot === 'string' ? path.resolve(e.workspaceRoot) : ''))
          .filter((r) => {
            if (!r) return false
            const root = path.parse(r).root
            return r !== root && path.isAbsolute(r)
          })
      : []
    const allowedRoots = [...new Set([...baseRoots, ...recordedRoots])]
    const entry = entries[idx]
    if (entry && entry.path && !isPathContainedInRoots(entry.path, allowedRoots)) {
      // #646: do not mutate history when deletion is refused.
      return { success: false, id, error: `Refusing to delete file outside allowed roots: ${entry.path}` }
    }
    entries.splice(idx, 1)
    if (entry && entry.path) {
      try {
        unlinkSync(entry.path)
      } catch (_err) { if (_err) { /* best-effort */ } /* ignore missing file */ }
      try {
        unlinkSync(entry.path.replace(/\.[^.]+$/, '.json'))
      } catch (_err) { if (_err) { /* best-effort */ } /* ignore missing sidecar */ }
    }

    await writeHistory(entries)
    return { success: true, id }
  })
}

/**
 * Register vault HTTP routes on DSH webServer.
 */
export function registerVaultRoutes(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-image-gen/vault',
    handler: safeJsonHandler(async (req, res) => {
      if (!isTrustedLocalRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'forbidden' }))
        return
      }

      if (req.method === 'GET') {
        const rejection = getRouteRejectionStatus(req, { connection: getConnection(ctx) })
        if (rejection !== undefined) {
          res.writeHead(rejection, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' }))
          return
        }
        const u = new URL(req.url, 'http://localhost')
        const q = u.searchParams.get('q') || ''
        const provider = u.searchParams.get('provider') || ''
        const aspect = u.searchParams.get('aspect') || ''
        const sort = u.searchParams.get('sort') || 'newest'
        const offset = u.searchParams.get('offset') || '0'
        const limit = u.searchParams.get('limit') || '30'
        const similarTo = u.searchParams.get('similarTo') || ''

        const entries = await readHistory()
        const result = similarTo
          ? await searchVaultEntries(entries, { q, provider, aspect, sort, offset, limit, similarTo }, ctx)
          : filterVaultEntries(entries, { q, provider, aspect, sort, offset, limit })
        if (result.error) {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: result.error }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, ...result }))
        return
      }

      if (req.method === 'DELETE') {
        const writeRejection = getRouteWriteRejectionStatus(req, { connection: getConnection(ctx) })
        if (writeRejection !== undefined) {
          res.writeHead(writeRejection, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: writeRejection === 401 ? 'unauthorized' : 'forbidden' }))
          return
        }
        const u = new URL(req.url, 'http://localhost')
        let id = u.searchParams.get('id')

        if (!id) {
          try {
            const buf = await readBoundedRequestBody(req, MAX_VAULT_BODY_BYTES)
            if (buf && buf.length > 0) {
              const body = JSON.parse(buf.toString('utf-8'))
              id = body?.id
            }
          } catch (err) {
            if (err?.statusCode === 413) {
              res.writeHead(413, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ ok: false, error: err.message }))
              return
            }
            /* body parse error falls through to missing id check */
          }
        }

        if (!id) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'Missing id parameter' }))
          return
        }

        const result = await deleteVaultEntry(id, { includeRecordedWorkspaceRoots: true })
        res.writeHead(result.success ? 200 : 404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: result.success, ...result }))
        return
      }

      res.writeHead(405, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Method not allowed' }))
    }, ctx),
  }), 'dsh-image-gen: vault route')
}
