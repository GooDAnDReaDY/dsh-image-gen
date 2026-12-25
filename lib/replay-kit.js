// lib/replay-kit.js — portable, sanitized replay/provenance manifests for image revisions (#682).
import { createRequire } from 'node:module'
import { getImageLineage, getReplayPayload, sanitizeLineageParams } from './lineage.js'

const require = createRequire(import.meta.url)
const PACKAGE = require('../package.json')
const SCHEMA = 'dsh-image-gen/replay-kit'
const VERSION = 1
const ALLOWED_TOOLS = new Set(['generate_image', 'edit_image'])
const FORBIDDEN_KEY = /key|secret|token|auth|password/i
const LOCAL_PATH = /^(?:[A-Za-z]:[\\/]|~[\\/]|\/(?:home|mnt|tmp|var|etc|opt|root|Users|private|workspace|data)(?:\/|$)|file:\/\/|data:)/i

function containsLocalPath(value) {
  if (typeof value === 'string') return LOCAL_PATH.test(value)
  if (Array.isArray(value)) return value.some(containsLocalPath)
  if (value && typeof value === 'object') return Object.entries(value).some(([key, val]) => FORBIDDEN_KEY.test(key) || containsLocalPath(val))
  return false
}

function safePrompt(value) {
  const text = String(value || '')
  if (!text) return ''
  const sanitized = sanitizeLineageParams({ prompt: text }).prompt
  return typeof sanitized === 'string' ? sanitized : text
}

function safeNode(node) {
  if (!node || typeof node !== 'object') return null
  return {
    revisionId: String(node.revisionId || ''),
    parentId: node.parentId ? String(node.parentId) : null,
    branchId: String(node.branchId || 'main'),
    operation: String(node.operation || 'unknown'),
    timestamp: node.timestamp || null,
    prompt: safePrompt(node.prompt),
    seed: node.seed ?? null,
    provider: String(node.provider || 'unknown'),
    model: String(node.model || 'unknown'),
    params: sanitizeLineageParams(node.params || {}),
  }
}

/** Build a portable kit from an existing history revision. No binary data or local paths. */
export function buildReplayKit(revisionId, historyEntries = []) {
  const lineage = getImageLineage(revisionId, historyEntries)
  if (!lineage) return { ok: false, error: `Revision "${revisionId}" not found in history.` }
  const replay = getReplayPayload(revisionId, historyEntries)
  if (!replay?.ok) return replay
  const entries = Array.isArray(historyEntries) ? historyEntries : []
  const targetEntry = entries.find((entry) => entry && (
    entry.id === lineage.target.revisionId ||
    entry.revisionId === lineage.target.revisionId ||
    entry.attachmentId === lineage.target.revisionId ||
    entry.path === lineage.target.path
  ))
  const params = sanitizeLineageParams(replay.params || {})
  return {
    ok: true,
    kit: {
      schema: SCHEMA,
      schemaVersion: VERSION,
      pluginVersion: PACKAGE.version,
      generatedAt: new Date().toISOString(),
      revisionId: lineage.target.revisionId,
      tool: replay.tool,
      provider: lineage.target.provider,
      model: lineage.target.model,
      prompt: safePrompt(lineage.target.prompt),
      seed: lineage.target.seed,
      params,
      assets: {
        sourceHash: targetEntry?.sourceHash || null,
        maskHash: targetEntry?.maskHash || null,
        referenceHash: targetEntry?.refHash || null,
        outputAttachmentId: targetEntry?.attachmentId || null,
      },
      lineage: {
        ancestry: (lineage.ancestry || []).map(safeNode).filter(Boolean),
        children: (lineage.children || []).map(safeNode).filter(Boolean),
        branchId: lineage.target.branchId,
        operation: lineage.target.operation,
      },
      reproducibilityNotes: replay.reproducibilityNotes,
    },
  }
}

/** Validate an imported kit and return the normalized replay request (no paid call is made). */
export function validateReplayKit(kit, options = {}) {
  const currentVersion = options.currentVersion || PACKAGE.version
  if (!kit || typeof kit !== 'object' || Array.isArray(kit)) return { ok: false, error: 'Replay kit must be an object.' }
  if (kit.schema !== SCHEMA || kit.schemaVersion !== VERSION) return { ok: false, error: 'Unsupported replay kit schema/version.' }
  if (!ALLOWED_TOOLS.has(kit.tool)) return { ok: false, error: `Unsupported replay tool: ${String(kit.tool || '')}` }
  if (!kit.revisionId || typeof kit.revisionId !== 'string') return { ok: false, error: 'Replay kit has no revisionId.' }
  if (!kit.params || typeof kit.params !== 'object' || Array.isArray(kit.params)) return { ok: false, error: 'Replay kit params must be an object.' }
  if (containsLocalPath(kit.params) || containsLocalPath(kit.prompt)) return { ok: false, error: 'Replay kit contains a local path or credential-like field.' }
  const params = sanitizeLineageParams(kit.params)
  if (kit.tool === 'generate_image' && !String(params.prompt || kit.prompt || '').trim()) {
    return { ok: false, error: 'Replay kit has no prompt.' }
  }
  const warnings = []
  if (kit.pluginVersion && currentVersion && kit.pluginVersion !== currentVersion) {
    warnings.push(`plugin_version_drift:${kit.pluginVersion}->${currentVersion}`)
  }
  if (!kit.assets || !Object.values(kit.assets).some(Boolean)) warnings.push('asset_hashes_missing')
  const requiresAssets = Boolean(kit.assets && (
    kit.assets.sourceHash || kit.assets.maskHash || kit.assets.referenceHash
  ))
  return {
    ok: true,
    tool: kit.tool,
    params: { ...params, ...(kit.prompt && !params.prompt ? { prompt: kit.prompt } : {}) },
    provider: kit.provider || null,
    model: kit.model || null,
    revisionId: kit.revisionId,
    requiresAssets,
    warnings,
    sourceKit: { schema: kit.schema, schemaVersion: kit.schemaVersion, pluginVersion: kit.pluginVersion || null },
  }
}
