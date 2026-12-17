import path from 'node:path'
import os from 'node:os'
import { existsSync, unlinkSync } from 'node:fs'
import { readHistory, writeHistory, withHistoryLock } from './history.js'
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
    if (cleanQ && !String(e.prompt || '').toLowerCase().includes(cleanQ)) {
      return false
    }
    if (cleanProvider && String(e.provider || '').toLowerCase() !== cleanProvider) {
      return false
    }
    if (aspect && !matchAspectRatio(e.width, e.height, aspect)) {
      return false
    }
    return true
  })

  filtered.sort((a, b) => {
    const timeA = a.createdAt ? Date.parse(a.createdAt) : 0
    const timeB = b.createdAt ? Date.parse(b.createdAt) : 0
    if (sort === 'oldest') {
      return timeA - timeB
    }
    return timeB - timeA
  })

  const total = filtered.length
  const sliced = filtered.slice(safeOffset, safeOffset + safeLimit)

  const items = sliced.map((e) => {
    const { path: _discardPath, ...safeEntry } = e
    return {
      id: e.id || e.attachmentId || String(e.createdAt || Math.random()),
      ...safeEntry,
      thumbnailUrl: e.thumbnailUrl || (e.attachmentId ? `/dsh-image-gen/image?id=${encodeURIComponent(e.attachmentId)}` : ''),
      url: e.attachmentId ? `/dsh-image-gen/image?id=${encodeURIComponent(e.attachmentId)}` : '',
    }
  })

  return {
    items,
    total,
    offset: safeOffset,
    limit: safeLimit,
    hasMore: safeOffset + safeLimit < total,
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


export function isPathContainedInRoots(targetPath, allowedRoots = []) {
  if (!targetPath || typeof targetPath !== 'string') return false
  const resolvedTarget = path.resolve(targetPath)
  for (const root of allowedRoots) {
    if (!root) continue
    try {
      const resolvedRoot = path.resolve(root)
      const rel = path.relative(resolvedRoot, resolvedTarget)
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
        return true
      }
    } catch (_err) {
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
      } catch (_err) { /* ignore missing file */ }
      try {
        unlinkSync(entry.path.replace(/\.[^.]+$/, '.json'))
      } catch (_err) { /* ignore missing sidecar */ }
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

        const entries = await readHistory()
        const result = filterVaultEntries(entries, { q, provider, aspect, sort, offset, limit })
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
