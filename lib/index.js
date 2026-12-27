// dsh-image-gen: a `generate_image` tool with pluggable providers.
//
// A provider turns a prompt into image bytes; everything after that is shared:
//   1. save the bytes through ctx.attachments (renders in the conversation);
//   2. write a durable copy under <workspace>/<outputDir>;
//   3. hand the tool card a same-origin URL that outlives the provider's link.
//
// Providers live in providers.js — the FAL queue protocol and any
// OpenAI-compatible images API. Which one runs is the `provider` setting.
//
// API keys are resolved per call through the credentials service (Settings ->
// Credentials, or $DSH_HOME/.credentials.yaml) under the configured reference,
// falling back to the process environment.

import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { isTrustedLocalRequest, getRouteRejectionStatus, getRouteWriteRejectionStatus, validateConfigBaseUrls, isTruthyFlag, getConnection, safeJsonHandler } from './security.js'
import { saveAndAttachResult, offloadHeavyImageData, compactSessionPayload } from './attachment-helper.js'
import { buildSemanticSlug, resolveSessionSlug, resolveAssetOutputDir } from './session-artifacts.js'
import {
  historyFile,
  findCachedGeneration,
  findCachedByPrompt,
  findCached,
  cachedResult,
  pruneHistory,
  readHistory,
  writeHistory,
  filterHistory,
  repairHistoryPermissions,
} from './history.js'
import { existsSync } from 'node:fs'
import path from 'node:path'
import {
  IMAGE_SIZES,
  OUTPUT_FORMATS,
  PROVIDER_KEYS,
  buildSidecar,
  normalizeMediaType,
  resolveApiKeyCandidates,
  testProviderConnection,
} from './providers.js'

import { resolveConversationImage, analyzeImageWithVision, validateImageSignature } from './resolve-image.js'
import { registerImageCommand } from './commands.js'
import { registerAllTools } from './register-tools.js'
import { registerPluginUpdater } from './updater.js'
import { registerVaultRoutes, readBoundedRequestBody, stripPathFields } from './vault.js'
import { registerLiveProgressRoutes } from './live-progress.js'
import { registerApprovalRoutes } from './approval-gate.js'
import { registerCanvasRoutes } from './canvas-route.js'
import { registerSettingsRoutes } from './settings-route.js'
import { registerSpendRoute } from './spend-route.js'
import { registerStudioRoutes } from './studio-routes.js'
import { clearAllAnchors } from './anchor-helpers.js'
import { clearSpendReservations } from './cost-meter.js'
import { registerDesignExportRoutes } from './design-export.js'
import { resetLoopGuard, getLoopGuardState } from './loop-guard.js'
import { Config, plainConfig, volatileConfig, publicConfig, ensureConfig } from './config-schema.js'
import { resolveSource } from './resolve-source.js'
import { getProviderCooldown } from './fallback-router.js'
import { loadAdaptiveHealth } from './adaptive-router.js'

export { IMAGE_SIZES, OUTPUT_FORMATS, PROVIDER_KEYS, buildSidecar, normalizeMediaType, resolveConversationImage, analyzeImageWithVision }
export { saveAndAttachResult, offloadHeavyImageData, compactSessionPayload }
export { buildSemanticSlug, resolveSessionSlug, resolveAssetOutputDir }
export {
  historyFile,
  findCachedGeneration,
  findCachedByPrompt,
  findCached,
  cachedResult,
  pruneHistory,
  readHistory,
  writeHistory,
  filterHistory,
  repairHistoryPermissions,
}

export { Config, plainConfig, volatileConfig, publicConfig, ensureConfig }
export { resolveSource }

export {
  loadInspirationCatalog,
  searchInspiration,
  getCatalogTaxonomy,
  formatInspirationMarkdown,
  formatInspirationTaxonomyMarkdown,
} from './inspiration-catalog.js'

export {
  buildComparisonTargets,
  parseModelIdentifier,
  compositeModelMatrixContactSheet,
  formatModelMatrixMarkdown,
  MODEL_CAPABILITIES,
} from './model-matrix-helpers.js'

export {
  composeBaoyuPrompt,
  getBaoyuTaxonomy,
  BAOYU_DEFAULT_SELECTION,
  BAOYU_LABELS_ZH,
} from './baoyu-compose.js'

export {
  CanvasMirror,
  getCanvasMirror,
} from './canvas-state.js'

export { registerCanvasRoutes } from './canvas-route.js'

export const name = '@goodandready/dsh-image-gen'

const IMAGE_ROUTE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/** #645: accept both the short client query names (mt/b/w/h) and the legacy long names. */
export function parseImageRouteQuery(query) {
  const rawMedia = String(query.get('mt') ?? query.get('mediaType') ?? 'image/png').trim().toLowerCase()
  const mediaType = IMAGE_ROUTE_MEDIA_TYPES.has(rawMedia) ? rawMedia : 'image/png'
  const readInt = (shortName, longName) => {
    const value = Number(query.get(shortName) ?? query.get(longName) ?? 0)
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
  }
  return {
    mediaType,
    bytes: readInt('b', 'bytes'),
    width: readInt('w', 'width'),
    height: readInt('h', 'height'),
  }
}

/** Settings namespace the Web card edits. */
const NS = 'dsh-image-gen'

export const inject = ['tools', 'attachments', 'credentials', 'webServer', 'settings', 'llm', 'systemPrompt']

// Cyrillic characters are kept on purpose: slugs are functional data derived
// from user prompts, so the regex is intentional and not a localized UI string (#587).
export function slugify(input) {
  const stem = String(input ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9Ѐ-ӿ]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return stem || 'image'
}

/** Resolve an API key for one call (credentials service first, then env). */
export async function resolveApiKey(ctx, ref) {
  if (!ref) return ''
  const candidates = resolveApiKeyCandidates(ref)

  for (const candidate of candidates) {
    try {
      const resolved = await ctx.credentials.resolve(credentialRef(candidate))
      if (resolved && resolved.value) return resolved.value
    } catch (_) { if (_) { /* best-effort */ }
      // Credential reference not found in service, try next candidate
    }
    const envVal = process.env[candidate]
    if (envVal) return envVal
  }
  return ''
}

/** Collect text chunks from llm.stream iterator.
 *  Canonical implementation lives in prompt-enhancer.js; re-exported for backwards compat. */
export { collectText } from './prompt-enhancer.js'

/** Expand short prompt via chat model; return original prompt on error.
 *  Canonical implementation lives in prompt-enhancer.js; re-exported for backwards compat. */
export { buildEnhancePromptSystemMessage } from './prompt-enhancer.js'

/** Expand short prompt via chat model; return original prompt on error.
 *  Canonical implementation lives in prompt-enhancer.js; re-exported for backwards compat. */
export { enhancePrompt } from './prompt-enhancer.js'

export function createSettingsAdapter(svc, { ns = NS, getLive = () => ({}), setLive = () => {} } = {}) {
  if (!svc) return undefined
  if (typeof svc.replace === 'function' || typeof svc.update === 'function' || typeof svc.mutate === 'function') {
    const getRevision = () => {
      try {
        return svc.describe?.().find((row) => row.ns === ns)?.revision
      } catch (_) {
        return undefined
      }
    }
    return {
      get: () => getLive(),
      replace: async (next) => {
        const parsed = plainConfig(Config(structuredClone(plainConfig(next))))
        // #600: the settings-service path must enforce the same SSRF policy as PUT /config.
        validateConfigBaseUrls(parsed, { allowCustomBaseUrl: isTruthyFlag(parsed.allowCustomBaseUrl) })
        const payload = volatileConfig(parsed)
        if (typeof svc.replace === 'function') {
          await svc.replace(ns, payload, getRevision())
        } else if (typeof svc.update === 'function') {
          await svc.update(ns, payload, getRevision())
        } else if (typeof svc.mutate === 'function') {
          await svc.mutate(ns, payload, getRevision())
        } else {
          throw new Error('Settings service has no replace, update, or mutate method')
        }
        setLive(parsed)
        return parsed
      },
      update: async (patch) => {
        const merged = plainConfig(Config({ ...publicConfig(getLive()), ...plainConfig(patch) }))
        // #600: validate base URLs on the settings-service update path too.
        validateConfigBaseUrls(merged, { allowCustomBaseUrl: isTruthyFlag(merged.allowCustomBaseUrl) })
        const payload = volatileConfig(merged)
        if (typeof svc.update === 'function') {
          await svc.update(ns, payload, getRevision())
        } else if (typeof svc.replace === 'function') {
          await svc.replace(ns, payload, getRevision())
        } else if (typeof svc.mutate === 'function') {
          await svc.mutate(ns, payload, getRevision())
        } else {
          throw new Error('Settings service has no update, replace, or mutate method')
        }
        setLive(merged)
        return merged
      },
      delete: async (key) => {
        const base = structuredClone(plainConfig(getLive()) || {})
        delete base[key]
        const merged = plainConfig(Config(base))
        const payload = volatileConfig(merged)
        if (typeof svc.replace === 'function') {
          await svc.replace(ns, payload, getRevision())
        } else if (typeof svc.update === 'function') {
          await svc.update(ns, payload, getRevision())
        } else if (typeof svc.mutate === 'function') {
          await svc.mutate(ns, payload, getRevision())
        } else {
          throw new Error('Settings service has no replace, update, or mutate method')
        }
        setLive(merged)
        return merged
      },
      watch: (cb) => {
        if (typeof svc.watch === 'function') return svc.watch(cb)
        return () => {}
      },
    }
  }
  return undefined
}

export function apply(ctx, rawConfig) {
  const config = ensureConfig(rawConfig)
  const baseConfig = plainConfig(config)
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: 'tool:image-generation',
      order: 121,
      text: 'To create images, call generate_image with a prompt and optional count, aspect_ratio, quality, or output_dir. '
        + 'The tool writes images to disk and shows them in the conversation. The model cannot see the image directly in the text stream; '
        + 'for quality inspection, verification of expected elements, or autonomous correction (Vision Loop), call analyze_image from the @goodandready/dsh-vision-bridge plugin '
        + 'or inspect_image_quality on the returned path.',
    })
  }

  let settingsApi
  let currentLiveConfig = null
  let toolController = null
  let getConfig = () => currentLiveConfig || config
  const live = () => plainConfig(getConfig() ?? {})

  const onConfigUpdated = () => {
    try {
      toolController?.sync?.()
    } catch (err) {
      if (typeof ctx.logger?.warn === 'function') {
        ctx.logger.warn(`[dsh-image-gen] reactive tool sync failed: ${err?.message || err}`)
      }
    }
  }

  let settingsSvc = null

  const readServedConfig = () => {
    if (typeof settingsSvc?.describe !== 'function') return null
    try {
      const row = settingsSvc.describe().find((r) => r?.ns === NS)
      if (!row || !row.value || (row.status !== undefined && row.status !== 'ready')) return null
      return Config(structuredClone(plainConfig(row.value)))
    } catch (_) {
      return null
    }
  }

  const adoptServed = () => {
    const next = readServedConfig()
    if (!next) return false
    currentLiveConfig = next
    getConfig = () => currentLiveConfig || config
    onConfigUpdated()
    return true
  }

  ctx.inject(['settings'], (sctx) => {
    settingsSvc = sctx.settings
    settingsApi = createSettingsAdapter(sctx.settings, {
      ns: NS,
      getLive: live,
      setLive: (c) => {
        currentLiveConfig = c
        onConfigUpdated()
      },
    })
    adoptServed()
    sctx.effect(() => () => {
      getConfig = () => config
      settingsApi = undefined
    })
  })

  // DSH 0.1.7-rc.2 and 0.2.0 share this contract: the Loader re-merges volatile
  // profile entries in place and announces it with loader/volatile-update.
  // settings.register exists in neither release, so the branch that used it was
  // dead code and the card's writes never reached the host.
  if (typeof ctx.on === 'function') {
    try {
      ctx.on('loader/volatile-update', () => {
        try {
          adoptServed()
        } catch (err) {
          const msg = `[dsh-image-gen] settings refresh failed: ${err?.message || err}`
          if (typeof ctx.logger?.warn === 'function') ctx.logger.warn(msg)
        }
      })
    } catch (err) {
      const msg = `[dsh-image-gen] volatile-update subscription failed: ${err?.message || err}`
      if (typeof ctx.logger?.warn === 'function') ctx.logger.warn(msg)
    }
  }

  // Serve the stored image so the tool card can show it inline.
  const imageHandler = safeJsonHandler(async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'GET only' }))
      return
    }
    if (!isTrustedLocalRequest(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'forbidden' }))
      return
    }
    const imgRejection = getRouteRejectionStatus(req, { connection: getConnection(ctx) })
    if (imgRejection !== undefined) {
      res.writeHead(imgRejection, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: imgRejection === 401 ? 'unauthorized' : 'forbidden' }))
      return
    }
    const query = new URL(req.url ?? '/', 'http://x').searchParams
    const id = query.get('id') ?? ''
    if (!/^sha256:[0-9a-f]{64}$/.test(id)) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'bad attachment id' }))
      return
    }

    const { mediaType, bytes, width, height } = parseImageRouteQuery(query)

    try {
      const stored = await ctx.attachments.readImage({
        attachmentId: id,
        mediaType,
        bytes,
        width,
        height,
      })
      res.writeHead(200, {
        'Content-Type': stored.ref?.mediaType || mediaType,
        'Content-Length': stored.data.byteLength,
        'Cache-Control': 'public, max-age=31536000, immutable',
      })
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      res.end(Buffer.isBuffer(stored.data) ? stored.data : Buffer.from(stored.data))
    } catch (_) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'attachment not found' }))
    }
  }, ctx)

  // Repair history file & directory permissions once on startup (#307, #318)
  repairHistoryPermissions()

  for (const path of ['/dsh-image-gen/image', '/dsh-fal-image-gen/image']) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path,
      handler: imageHandler,
    }), `dsh-image-gen: image route ${path}`)
  }

  // Settings REST routes (#295)
  registerSettingsRoutes(ctx, {
    live,
    getSettingsApi: () => settingsApi,
    setLiveConfig: (c) => {
      currentLiveConfig = c
      onConfigUpdated()
    },
  })

  // One-click plugin updater route per DSH standard
  ctx.effect(() => registerPluginUpdater(ctx, {
    endpoint: '/api/dsh-image-gen/update',
    packageName: '@goodandready/dsh-image-gen',
    manifestUrl: new URL('../package.json', import.meta.url),
  }), 'dsh-image-gen: plugin updater route')

  // Provider connection diagnostics probe (#419)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-image-gen/diagnostics/test',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'GET or POST only' }))
        return
      }
      if (!isTrustedLocalRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'forbidden' }))
        return
      }
      const histRejection = getRouteRejectionStatus(req, { connection: getConnection(ctx) })
      if (histRejection !== undefined) {
        res.writeHead(histRejection, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: histRejection === 401 ? 'unauthorized' : 'forbidden' }))
        return
      }
      const diagRejection = req.method === 'POST'
        ? getRouteWriteRejectionStatus(req, { connection: getConnection(ctx) })
        : getRouteRejectionStatus(req, { connection: getConnection(ctx) })
      if (diagRejection !== undefined) {
        res.writeHead(diagRejection, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: diagRejection === 401 ? 'unauthorized' : 'forbidden' }))
        return
      }
      try {
        const u = new URL(req.url, 'http://localhost')
        let qProvider = u.searchParams.get('provider')
        if (!qProvider && req.method === 'POST') {
          try {
            const buf = await readBoundedRequestBody(req, 16 * 1024)
            if (buf && buf.length > 0) {
              const body = JSON.parse(buf.toString('utf8'))
              if (body && typeof body.provider === 'string') {
                qProvider = body.provider
              }
            }
          } catch (_err) { if (_err) { /* best-effort */ }
            /* ignore JSON body parse errors, fallback to URL query or live config */
          }
        }
        const effectiveCfg = live()
        const provider = (typeof qProvider === 'string' && qProvider.trim())
          || (typeof effectiveCfg?.provider === 'string' && effectiveCfg.provider.trim())
          || 'fal'
        const deps = {
          fetchImpl: fetch,
          resolveKey: (ref) => resolveApiKey(ctx, ref),
          cfg: effectiveCfg,
          ctx,
        }
        const result = await testProviderConnection(deps, provider)
        const guardState = getLoopGuardState(provider)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ provider, loopGuard: guardState, ...result }))
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: err.message }))
      }
    }, ctx),
  }), 'dsh-image-gen: diagnostics test route')

  // Adaptive routing health snapshot (#673): local aggregates only, explicit refresh from Diagnostics.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-image-gen/diagnostics/health',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'GET only' }))
        return
      }
      if (!isTrustedLocalRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'forbidden' }))
        return
      }
      const rejection = getRouteRejectionStatus(req, { connection: getConnection(ctx) })
      if (rejection !== undefined) {
        res.writeHead(rejection, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' }))
        return
      }
      try {
        const cooldowns = Object.fromEntries(PROVIDER_KEYS.map((k) => [k, getProviderCooldown(k)]))
        const health = await loadAdaptiveHealth({ cooldowns })
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: true, ...health }))
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: err.message }))
      }
    }, ctx),
  }), 'dsh-image-gen: diagnostics health route')

  // Generation history: in-memory list filtered by filesystem existence.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-image-gen/history',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'GET only' }))
        return
      }
      if (!isTrustedLocalRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'forbidden' }))
        return
      }
      const statusRejection = getRouteRejectionStatus(req, { connection: getConnection(ctx) })
      if (statusRejection !== undefined) {
        res.writeHead(statusRejection, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: statusRejection === 401 ? 'unauthorized' : 'forbidden' }))
        return
      }
      const exists = (p) => existsSync(p)
      const entries = await readHistory()
      const withThumbs = filterHistory(entries, exists).map((e) => ({
        ...stripPathFields(e),
        thumbnailUrl: e.attachmentId ? `/dsh-image-gen/image?id=${encodeURIComponent(e.attachmentId)}` : '',
      }))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(withThumbs))
    }, ctx),
  }), 'dsh-image-gen: history route')

  // Vault route (#159)
  registerVaultRoutes(ctx)

  // Budget dashboard data (#628)
  registerSpendRoute(ctx)

  // Studio & workbench routes (#432-#439, #456)
  // #611: batch queue executes real registered tools. Without this wiring the
  // queue would fail every item with "executor not configured" (honest, but
  // non-functional); the wrapped execute also keeps enabled:false/progress
  // semantics identical to direct tool calls.
  const batchExecutor = async (toolName, params, execution = {}) => {
    const name = String(toolName || '')
    if (!name || name === 'enqueue_batch_jobs' || name === 'manage_batch_queue') {
      throw new Error(`Batch executor: tool "${name}" cannot execute another batch job`)
    }
    const tools = ctx.tools
    const tool = tools && typeof tools.get === 'function'
      ? tools.get(name)
      : (tools && Array.isArray(tools.list) ? tools.list.find((t) => t && t.name === name) : null)
    if (!tool || typeof tool.execute !== 'function') {
      throw new Error(`Batch executor: tool "${name}" is not registered`)
    }
    return tool.execute(params || {}, {
      signal: execution.signal,
      callId: `batch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    })
  }

  // #636: the Studio queue panel uses the same executor as the batch tools.
  registerStudioRoutes(ctx, { executor: batchExecutor })

  // Design export route (#446)
  registerDesignExportRoutes(ctx, { resolveSource })

  registerLiveProgressRoutes(ctx)
  registerApprovalRoutes(ctx)
  registerCanvasRoutes(ctx)

  // #456: Safe image offload and context compaction guard for multi-turn sessions
  if ('middleware' in ctx && typeof ctx.middleware === 'function') {
    ctx.middleware(async (session, next) => {
      if (session && typeof session.content === 'string' && session.content.includes('data:image/')) {
        try {
          session.content = await offloadHeavyImageData(session.content, { ctx })
        } catch (err) {
          if (typeof ctx.logger?.debug === 'function') ctx.logger.debug(`[dsh-image-gen] session offload: ${err?.message || err}`)
        }
      }
      if (session && Array.isArray(session.elements)) {
        for (const el of session.elements) {
          if (el && el.attrs && typeof el.attrs.src === 'string' && el.attrs.src.startsWith('data:image/')) {
            try {
              el.attrs.src = await offloadHeavyImageData(el.attrs.src, { ctx })
            } catch (err) {
          if (typeof ctx.logger?.debug === 'function') ctx.logger.debug(`[dsh-image-gen] session offload: ${err?.message || err}`)
        }
          }
        }
      }
      return next()
    })
  }
  if (typeof ctx.on === 'function') {
    const offloadSessionMsg = async (session) => {
      if (session && typeof session.content === 'string' && session.content.includes('data:image/')) {
        try {
          session.content = await offloadHeavyImageData(session.content, { ctx })
        } catch (err) {
          if (typeof ctx.logger?.debug === 'function') ctx.logger.debug(`[dsh-image-gen] session offload: ${err?.message || err}`)
        }
      }
    }
    try {
      ctx.on('before-send', offloadSessionMsg)
    } catch (err) {
      if (typeof ctx.logger?.debug === 'function') ctx.logger.debug(`[dsh-image-gen] before-send hook: ${err?.message || err}`)
    }
    try {
      ctx.on('session/before-send', offloadSessionMsg)
    } catch (err) {
      if (typeof ctx.logger?.debug === 'function') ctx.logger.debug(`[dsh-image-gen] session/before-send hook: ${err?.message || err}`)
    }
  }

  // Reset loop guard when user sends a new message (#370)
  if (typeof ctx.on === 'function') {
    ctx.on('user/message', (session) => {
      const sid = session?.id || session?.sessionId || session?.conversationId
      if (sid) resetLoopGuard(sid)
      else resetLoopGuard()
    })
    ctx.on('chat/message', (session) => {
      if (session?.id) resetLoopGuard(session.id)
    })
    ctx.on('message', (session) => {
      if (session?.id) resetLoopGuard(session.id)
    })
  }

  // Session and cache teardown cleanup effect (#370)
  ctx.effect(() => () => {
    clearAllAnchors()
    resetLoopGuard() // clears ALL session states from memory
  }, 'dsh-image-gen: session cleanup')

  // Tool registrations live in register-tools.js; each tool is a labeled ctx.effect (#216).
  // #606: private/loopback reference URLs are allowed only when the active
  // provider is the local backend (ComfyUI/A1111). Everything else stays
  // fail-closed against SSRF.
  const resolveSourceForTools = (toolCtx, toolExec, ref) => {
    let activeProvider = ''
    try {
      const cfg = typeof live === 'function' ? live() : baseConfig
      activeProvider = cfg && typeof cfg.provider === 'string' ? cfg.provider : ''
    } catch (_err) {
      activeProvider = ''
    }
    return resolveSource(toolCtx, toolExec, ref, { allowPrivate: activeProvider === 'local' })
  }

  // Top-level /image slash command (#152)
  registerImageCommand(ctx, {
    config: baseConfig,
    live,
    saveAndAttachResult,
    resolveSource: resolveSourceForTools,
    slugify,
    resolveApiKey,
  })

  toolController = registerAllTools(ctx, {
    config: baseConfig,
    live,
    saveAndAttachResult,
    resolveSource: resolveSourceForTools,
    slugify,
    resolveApiKey,
    executor: batchExecutor,
  })

  ctx.effect(() => () => {
    toolController?.dispose?.()
    clearSpendReservations()
  }, 'dsh-image-gen: tool registration cleanup')
}


export { saveImageToWorkspace, deleteImageFromWorkspace, workspaceImageName } from './workspace-save.js'
export { selectedWatermark, watermarkCapability, applyWatermarkToPayload } from './watermark.js'
export { getGalleryDB, addGalleryItem, getGalleryItems, deleteGalleryItem, isTombstoned, toggleFavorite } from './gallery-store.js'
