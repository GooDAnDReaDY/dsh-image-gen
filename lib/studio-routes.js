// lib/studio-routes.js
// REST endpoints for studio/workbench extensions (#432-#439, #456).
// Keeps lib/index.js thin and under 800 lines (#216).

import { isTrustedLocalRequest, getRouteRejectionStatus, getRouteWriteRejectionStatus, getConnection, safeJsonHandler } from './security.js'
import { readBoundedRequestBody, stripPathFields } from './vault.js'
import { readHistory } from './history.js'
import { getAllRecipes } from './recipes.js'
import { getComfyTemplates } from './comfy-catalog.js'
import { getCapabilityRegistry } from './capabilities.js'
import { getAllProjectProfiles, saveCustomProfile } from './project-profiles.js'
import { getStagingSession, reviewStagedEdit } from './inpaint-staging.js'
import {
  getBatchQueue,
  getBatchProgress,
  getQueueStoragePath,
  loadBatchQueues,
  enqueueBatch,
  cancelBatch,
  retryFailedBatchItems,
  processBatchItems,
  reconcileQueueOnStartup,
} from './batch-queue.js'
import {
  getVariantSession,
  selectVariantWinner,
  createVariantSession,
} from './variant-selection.js'
import { getImageLineage } from './lineage.js'
import { compactSessionPayload } from './attachment-helper.js'

export function registerStudioRoutes(ctx, deps = {}) {
  // #636: the queue route can execute registered tools through the same
  // executor the batch tools use; absent executor stays an honest error.
  const batchExecutor = typeof deps.executor === 'function' ? deps.executor : null
  // #556: defence-in-depth — every studio route first requires a trusted local client
  const rejectUntrustedStudioRequest = (req, res) => {
    if (!isTrustedLocalRequest(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'forbidden: local trusted requests only' }))
      return true
    }
    return false
  }
  // Reconcile batch queues on startup (#437; async lock-based persistence #554)
  Promise.resolve(reconcileQueueOnStartup()).catch((_err) => { if (_err) { /* best-effort */ }
    // Non-fatal if queue storage is empty or initial
  })

  // Recipes route (#432)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-image-gen/recipes',
    handler: safeJsonHandler(async (req, res) => {
      if (rejectUntrustedStudioRequest(req, res)) return
      if (req.method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'GET only' }))
        return
      }
      const rejection = getRouteRejectionStatus(req, { connection: getConnection(ctx) })
      if (rejection !== undefined) {
        res.writeHead(rejection, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, recipes: getAllRecipes() }))
    }, ctx),
  }), 'dsh-image-gen: recipes route')

  // Comfy templates route (#433)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-image-gen/comfy/templates',
    handler: safeJsonHandler(async (req, res) => {
      if (rejectUntrustedStudioRequest(req, res)) return
      if (req.method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'GET only' }))
        return
      }
      const rejection = getRouteRejectionStatus(req, { connection: getConnection(ctx) })
      if (rejection !== undefined) {
        res.writeHead(rejection, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, templates: getComfyTemplates() }))
    }, ctx),
  }), 'dsh-image-gen: comfy templates route')

  // Capabilities route (#434)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-image-gen/capabilities',
    handler: safeJsonHandler(async (req, res) => {
      if (rejectUntrustedStudioRequest(req, res)) return
      if (req.method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'GET only' }))
        return
      }
      const rejection = getRouteRejectionStatus(req, { connection: getConnection(ctx) })
      if (rejection !== undefined) {
        res.writeHead(rejection, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, registry: getCapabilityRegistry() }))
    }, ctx),
  }), 'dsh-image-gen: capabilities route')

  // Project profiles route (#435)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-image-gen/profiles',
    handler: safeJsonHandler(async (req, res) => {
      if (rejectUntrustedStudioRequest(req, res)) return
      const rejection = req.method === 'POST'
        ? getRouteWriteRejectionStatus(req, { connection: getConnection(ctx) })
        : getRouteRejectionStatus(req, { connection: getConnection(ctx) })
      if (rejection !== undefined) {
        res.writeHead(rejection, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' }))
        return
      }
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, profiles: getAllProjectProfiles() }))
        return
      }
      if (req.method === 'POST') {
        try {
          const body = await readBoundedRequestBody(req, 1024 * 1024)
          const data = JSON.parse(body.toString('utf8'))
          const saved = await saveCustomProfile(data)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, profile: saved }))
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: err.message }))
        }
        return
      }
      res.writeHead(405, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'GET or POST only' }))
    }, ctx),
  }), 'dsh-image-gen: project profiles route')

  // Inpaint staging route (#436)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-image-gen/staging',
    handler: safeJsonHandler(async (req, res) => {
      if (rejectUntrustedStudioRequest(req, res)) return
      const rejection = req.method === 'POST'
        ? getRouteWriteRejectionStatus(req, { connection: getConnection(ctx) })
        : getRouteRejectionStatus(req, { connection: getConnection(ctx) })
      if (rejection !== undefined) {
        res.writeHead(rejection, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' }))
        return
      }
      const url = new URL(req.url, 'http://localhost')
      if (req.method === 'GET') {
        const stageId = url.searchParams.get('stageId')
        const session = stageId ? getStagingSession(stageId) : null
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: Boolean(session), session }))
        return
      }
      if (req.method === 'POST') {
        try {
          const body = await readBoundedRequestBody(req, 1024 * 1024)
          const data = JSON.parse(body.toString('utf8'))
          const review = await reviewStagedEdit(data.stageId, data.action, data)
          res.writeHead(review.ok ? 200 : 400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(review))
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: err.message }))
        }
        return
      }
      res.writeHead(405, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'GET or POST only' }))
    }, ctx),
  }), 'dsh-image-gen: staging route')

  // Batch queue route (#437, #636)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-image-gen/queue',
    handler: safeJsonHandler(async (req, res) => {
      if (rejectUntrustedStudioRequest(req, res)) return
      const rejection = req.method === 'POST'
        ? getRouteWriteRejectionStatus(req, { connection: getConnection(ctx) })
        : getRouteRejectionStatus(req, { connection: getConnection(ctx) })
      if (rejection !== undefined) {
        res.writeHead(rejection, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' }))
        return
      }
      const storagePath = getQueueStoragePath()
      const sendJson = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      const url = new URL(req.url, 'http://localhost')
      if (req.method === 'GET') {
        const batchId = url.searchParams.get('batchId')
        if (!batchId) {
          // #636: all batches with a compact progress summary for the Studio panel.
          const queues = await loadBatchQueues(storagePath)
          const progress = queues.map((batch) => getBatchProgress(batch))
          const batches = queues.map((batch, index) => ({
            batchId: batch.batchId,
            name: batch.name,
            status: batch.status,
            concurrency: batch.concurrency,
            createdAt: batch.createdAt,
            itemsTotal: progress[index].total,
            queued: progress[index].queued,
            running: progress[index].running,
            succeeded: progress[index].completed,
            failed: progress[index].failed,
            cancelled: progress[index].cancelled,
          }))
          sendJson(200, { ok: true, batches, progress })
          return
        }
        const batch = await getBatchQueue(batchId, storagePath)
        const progress = batch ? getBatchProgress(batch) : null
        sendJson(200, { ok: Boolean(batch), batch, progress })
        return
      }
      if (req.method === 'POST') {
        try {
          const body = await readBoundedRequestBody(req, 1024 * 1024)
          const parsed = JSON.parse(body.toString('utf8'))
          const data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
          const action = typeof data.action === 'string' ? data.action : ''
          const resultStatus = (result) => {
            if (result && result.ok) return 200
            return /^Batch /.test(String(result?.error || '')) ? 404 : 400
          }
          if (!action) {
            // Backward compatibility: a plain body is an enqueue request.
            const batch = await enqueueBatch(data, storagePath)
            sendJson(200, { ok: true, batch })
            return
          }
          if (action === 'cancel') {
            if (!data.batchId) {
              sendJson(400, { ok: false, error: 'batchId required' })
              return
            }
            const result = await cancelBatch(data.batchId, data.itemId || null, storagePath)
            sendJson(resultStatus(result), result)
            return
          }
          if (action === 'retry') {
            if (!data.batchId) {
              sendJson(400, { ok: false, error: 'batchId required' })
              return
            }
            const itemIds = Array.isArray(data.itemIds)
              ? data.itemIds
              : (data.itemId ? [data.itemId] : null)
            const result = await retryFailedBatchItems(data.batchId, itemIds, storagePath)
            sendJson(resultStatus(result), result)
            return
          }
          if (action === 'process') {
            if (!data.batchId) {
              sendJson(400, { ok: false, error: 'batchId required' })
              return
            }
            const batch = await getBatchQueue(data.batchId, storagePath)
            if (!batch) {
              sendJson(404, { ok: false, error: `Batch "${data.batchId}" not found` })
              return
            }
            if (!batchExecutor) {
              sendJson(400, { ok: false, error: 'executor not configured' })
              return
            }
            const result = await processBatchItems(data.batchId, batchExecutor, storagePath, {
              signal: req.signal || null,
            })
            sendJson(200, result)
            return
          }
          sendJson(400, { ok: false, error: `Unknown action: ${action}` })
        } catch (err) {
          sendJson(400, { ok: false, error: err.message })
        }
        return
      }
      res.writeHead(405, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'GET or POST only' }))
    }, ctx),
  }), 'dsh-image-gen: batch queue route')

  // Variant comparison route (#438)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-image-gen/variants',
    handler: safeJsonHandler(async (req, res) => {
      if (rejectUntrustedStudioRequest(req, res)) return
      const rejection = req.method === 'POST'
        ? getRouteWriteRejectionStatus(req, { connection: getConnection(ctx) })
        : getRouteRejectionStatus(req, { connection: getConnection(ctx) })
      if (rejection !== undefined) {
        res.writeHead(rejection, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' }))
        return
      }
      const url = new URL(req.url, 'http://localhost')
      if (req.method === 'GET') {
        const selectionId = url.searchParams.get('selectionId')
        const session = selectionId ? getVariantSession(selectionId) : null
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: Boolean(session), session }))
        return
      }
      if (req.method === 'POST') {
        try {
          const body = await readBoundedRequestBody(req, 1024 * 1024)
          const data = JSON.parse(body.toString('utf8'))
          let result
          if (data.action === 'select' || data.winnerIndex !== undefined || data.winnerPath) {
            result = await selectVariantWinner(data.selectionId, data)
          } else {
            result = { ok: true, session: await createVariantSession(data) }
          }
          res.writeHead(result.ok !== false ? 200 : 400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(result))
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: err.message }))
        }
        return
      }
      res.writeHead(405, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'GET or POST only' }))
    }, ctx),
  }), 'dsh-image-gen: variants route')

  // Image lineage route (#439)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-image-gen/lineage',
    handler: safeJsonHandler(async (req, res) => {
      if (rejectUntrustedStudioRequest(req, res)) return
      if (req.method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'GET only' }))
        return
      }
      const rejection = getRouteRejectionStatus(req, { connection: getConnection(ctx) })
      if (rejection !== undefined) {
        res.writeHead(rejection, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' }))
        return
      }
      const url = new URL(req.url, 'http://localhost')
      const revisionId = url.searchParams.get('revisionId')
      if (!revisionId) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'revisionId parameter required' }))
        return
      }
      try {
        const entries = await readHistory()
        const lineage = getImageLineage(revisionId, entries)
        const safeLineage = lineage ? {
          ...lineage,
          target: stripPathFields(lineage.target),
          ancestry: (lineage.ancestry || []).map(stripPathFields),
          children: (lineage.children || []).map(stripPathFields),
        } : null
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: Boolean(lineage), lineage: safeLineage }))
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: err.message }))
      }
    }, ctx),
  }), 'dsh-image-gen: lineage route')

  // Offload & compaction route (#456)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-image-gen/offload',
    handler: safeJsonHandler(async (req, res) => {
      // #556: trusted-local guard runs as the very first step
      if (!isTrustedLocalRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'forbidden' }))
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'POST only' }))
        return
      }
      const offRejection = getRouteWriteRejectionStatus(req, { connection: getConnection(ctx) })
      if (offRejection !== undefined) {
        res.writeHead(offRejection, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: offRejection === 401 ? 'unauthorized' : 'forbidden' }))
        return
      }
      try {
        const bodyBuf = await readBoundedRequestBody(req, 10 * 1024 * 1024)
        const payload = JSON.parse(bodyBuf.toString('utf8'))
        const compacted = await compactSessionPayload(payload?.content ?? payload, { ctx, threshold: payload?.threshold })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, compacted }))
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: err.message }))
      }
    }, ctx),
  }), 'dsh-image-gen: offload route')
}

