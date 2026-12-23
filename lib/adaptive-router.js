// lib/adaptive-router.js — Provider/model health telemetry and adaptive routing snapshot (#673).
// Aggregates durable generation history (successes/latency/cost/quality) with a bounded
// failure journal under DSH_HOME. No network calls; writes are best-effort and atomic.

import { resolveDshDataPath, readJsonArraySync, withJsonArrayLock } from './json-store.js'
import { readHistory } from './history.js'

export const PROVIDER_HEALTH_FILE = 'router-health.json'
export const DEFAULT_HEALTH_WINDOW_MS = 7 * 86400000
const MAX_FAILURE_EVENTS = 240
const ERROR_CLASSES = new Set([
  'rate_limit', 'timeout', 'server_error', 'auth', 'quota', 'network',
  'policy', 'invalid_request', 'aborted', 'other',
])

export function providerHealthFile() {
  return resolveDshDataPath(PROVIDER_HEALTH_FILE, { envName: 'DSH_ROUTER_HEALTH_PATH' })
}

/** Classify an error/status message into a stable telemetry category (no raw text retained). */
export function classifyProviderError(error) {
  const raw = typeof error === 'string' ? error : (error?.message || error?.reason || String(error || ''))
  const msg = raw.toLowerCase()
  if (!msg.trim()) return 'other'
  if (error?.name === 'AbortError' || msg.includes('abort') || msg.includes('cancel')) return 'aborted'
  if (/content policy|safety system|nsfw|moderation|invalid_prompt|prompt is required|empty prompt|unsupported image format/.test(msg)) return 'policy'
  if (msg.includes('429') || msg.includes('rate limit') || msg.includes('too many requests') || msg.includes('resource_exhausted')) return 'rate_limit'
  if (msg.includes('402') || msg.includes('payment required') || msg.includes('insufficient_quota') || msg.includes('quota') || msg.includes('balance is insufficient') || msg.includes('credit')) return 'quota'
  if (msg.includes('timeout') || msg.includes('timed out') || msg.includes('etimedout') || msg.includes('deadline')) return 'timeout'
  if (/500|502|503|504|bad gateway|service unavailable|gateway timeout|internal server/.test(msg)) return 'server_error'
  if (/econnrefused|econnreset|enotfound|fetch failed|network/.test(msg)) return 'network'
  if (/401|403|unauthorized|forbidden|invalid api key|invalid key|api key missing|api_key_invalid/.test(msg)) return 'auth'
  if (/400|bad request|invalid argument|invalid parameter/.test(msg)) return 'invalid_request'
  return 'other'
}

function normalizeErrorClass(value) {
  if (typeof value === 'string' && ERROR_CLASSES.has(value)) return value
  return classifyProviderError(value)
}

/** Append one sanitized provider failure event to the bounded journal (best-effort). */
export async function recordProviderFailure(event, options = {}) {
  const provider = String(event?.provider || '').trim().toLowerCase()
  if (!provider) return false
  const timestamp = Number.isFinite(event?.timestamp) ? event.timestamp : Date.now()
  const entry = {
    timestamp: new Date(timestamp).toISOString(),
    provider,
    model: typeof event?.model === 'string' && event.model.trim() ? event.model.trim() : '',
    durationMs: Number.isFinite(event?.durationMs) ? Math.max(0, Math.round(event.durationMs)) : 0,
    errorClass: normalizeErrorClass(event?.errorClass || event?.error),
  }
  try {
    await withJsonArrayLock(options.path || providerHealthFile(), (arr) => {
      arr.push(entry)
      if (arr.length > MAX_FAILURE_EVENTS) arr.splice(0, arr.length - MAX_FAILURE_EVENTS)
    }, { waitMs: options.waitMs || 2000 })
    return true
  } catch (err) {
    if (options.logger && typeof options.logger.debug === 'function') {
      options.logger.debug(`[dsh-image-gen] provider telemetry write skipped: ${err?.message || err}`)
    }
    return false
  }
}

/** Read sanitized failure events (returns [] on missing/corrupt file). */
export function readProviderFailureEvents(options = {}) {
  return readJsonArraySync(options.path || providerHealthFile())
    .filter((entry) => entry && typeof entry === 'object' && typeof entry.provider === 'string')
}

/** Test/maintenance helper: clear the failure journal under lock. */
export async function clearProviderFailureEvents(options = {}) {
  try {
    await withJsonArrayLock(options.path || providerHealthFile(), (arr) => { arr.length = 0 }, { waitMs: options.waitMs || 2000 })
    return true
  } catch (_err) {
    return false
  }
}

function emptyBucket() {
  return {
    attempts: 0, successes: 0, failures: 0,
    latencySumMs: 0, latencySamples: 0,
    costTotalUsd: 0, costSamples: 0,
    qualitySamples: 0, qualityScoreSum: 0, qualityPassedCount: 0,
    errorTypes: {}, lastErrorClass: null, lastFailureAt: null,
  }
}

function getBucket(map, key) {
  if (!key) return null
  if (!map.has(key)) map.set(key, emptyBucket())
  return map.get(key)
}

function round(value, digits) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function finalizeBucket(bucket, cooldownMs = 0, cascadeCircuit = false) {
  const attempts = bucket.attempts
  const successRate = attempts ? round(bucket.successes / attempts, 4) : null
  const failureRate = attempts ? round(bucket.failures / attempts, 4) : null
  const cooldownRemainingMs = Math.max(0, Math.round(Number(cooldownMs) || 0))
  const degraded = attempts >= 3 && failureRate >= 0.5
  return {
    attempts,
    successes: bucket.successes,
    failures: bucket.failures,
    successRate,
    failureRate,
    avgLatencyMs: bucket.latencySamples ? Math.round(bucket.latencySumMs / bucket.latencySamples) : null,
    totalCostUsd: round(bucket.costTotalUsd, 6),
    avgCostUsd: bucket.costSamples ? round(bucket.costTotalUsd / bucket.costSamples, 6) : null,
    qualitySamples: bucket.qualitySamples,
    avgQualityScore: bucket.qualitySamples ? round(bucket.qualityScoreSum / bucket.qualitySamples, 4) : null,
    qualityPassRate: bucket.qualitySamples ? round(bucket.qualityPassedCount / bucket.qualitySamples, 4) : null,
    errorTypes: { ...bucket.errorTypes },
    lastErrorClass: bucket.lastErrorClass,
    lastFailureAt: bucket.lastFailureAt,
    cooldownRemainingMs,
    circuitOpen: cooldownRemainingMs > 0 || cascadeCircuit,
    degraded,
    healthy: cooldownRemainingMs <= 0 && !cascadeCircuit && !degraded,
  }
}

/**
 * Pure aggregation of history entries + failure journal + cooldowns into provider/model health.
 * History contributes successes, latency, cost and quality; failure events contribute failures.
 */
export function buildAdaptiveHealth({
  entries = [],
  failureEvents = [],
  cooldowns = {},
  now = Date.now(),
  windowMs = DEFAULT_HEALTH_WINDOW_MS,
} = {}) {
  const cutoff = Number.isFinite(windowMs) && windowMs > 0 ? now - windowMs : -Infinity
  const providerBuckets = new Map()
  const modelBuckets = new Map()
  const inWindow = (timestamp) => !Number.isFinite(timestamp) ? true : timestamp >= cutoff

  for (const [provider, remaining] of Object.entries(cooldowns || {})) {
    if (Number.isFinite(Number(remaining)) && String(provider).trim()) getBucket(providerBuckets, String(provider).trim().toLowerCase())
  }

  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== 'object') continue
    const provider = String(entry.provider || '').trim().toLowerCase()
    if (!provider) continue
    const timestamp = entry.createdAt ? Date.parse(entry.createdAt) : NaN
    if (Number.isFinite(timestamp) && !inWindow(timestamp)) continue
    const model = typeof entry.model === 'string' && entry.model.trim() ? entry.model.trim() : ''
    const buckets = [getBucket(providerBuckets, provider)]
    if (model) buckets.push(getBucket(modelBuckets, `${provider}:${model.toLowerCase()}`))
    for (const bucket of buckets) {
      if (!bucket) continue
      bucket.attempts++
      bucket.successes++
      if (Number.isFinite(entry.latencyMs) && entry.latencyMs >= 0) {
        bucket.latencySumMs += entry.latencyMs
        bucket.latencySamples++
      }
      if (Number.isFinite(entry.cost) && entry.cost >= 0) {
        bucket.costTotalUsd += entry.cost
        bucket.costSamples++
      }
      if (Number.isFinite(entry.qualityScore) || typeof entry.qualityPassed === 'boolean') {
        bucket.qualitySamples++
        if (Number.isFinite(entry.qualityScore)) bucket.qualityScoreSum += entry.qualityScore
        if (entry.qualityPassed === true) bucket.qualityPassedCount++
      }
    }
  }

  for (const event of Array.isArray(failureEvents) ? failureEvents : []) {
    if (!event || typeof event !== 'object') continue
    const provider = String(event.provider || '').trim().toLowerCase()
    if (!provider) continue
    const timestamp = Number.isFinite(event.timestamp) ? event.timestamp : Date.parse(event.timestamp || '')
    if (Number.isFinite(timestamp) && !inWindow(timestamp)) continue
    const model = typeof event.model === 'string' && event.model.trim() ? event.model.trim() : ''
    const errorClass = normalizeErrorClass(event.errorClass)
    const buckets = [getBucket(providerBuckets, provider)]
    if (model) buckets.push(getBucket(modelBuckets, `${provider}:${model.toLowerCase()}`))
    for (const bucket of buckets) {
      if (!bucket) continue
      bucket.attempts++
      bucket.failures++
      bucket.errorTypes[errorClass] = (bucket.errorTypes[errorClass] || 0) + 1
      bucket.lastErrorClass = errorClass
      bucket.lastFailureAt = Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null
      if (Number.isFinite(event.durationMs) && event.durationMs >= 0) {
        bucket.latencySumMs += event.durationMs
        bucket.latencySamples++
      }
    }
  }

  const providers = {}
  const cooldownByProvider = {}
  for (const [provider, bucket] of providerBuckets) {
    const cooldownMs = Math.max(0, Number(cooldowns?.[provider]) || 0)
    cooldownByProvider[provider] = cooldownMs
    providers[provider] = finalizeBucket(bucket, cooldownMs)
  }
  const models = {}
  for (const [key, bucket] of modelBuckets) {
    const provider = key.slice(0, key.indexOf(':'))
    const providerStats = providers[provider]
    const cooldownMs = cooldownByProvider[provider] || 0
    models[key] = finalizeBucket(bucket, cooldownMs, Boolean(providerStats?.circuitOpen))
  }

  const providerList = Object.entries(providers)
  const totalAttempts = providerList.reduce((sum, [, stats]) => sum + stats.attempts, 0)
  const totalFailures = providerList.reduce((sum, [, stats]) => sum + stats.failures, 0)
  const unhealthyProviders = providerList
    .filter(([, stats]) => stats.circuitOpen || stats.degraded)
    .map(([provider]) => provider)

  return {
    generatedAt: new Date(now).toISOString(),
    windowMs,
    providers,
    models,
    summary: {
      providers: providerList.length,
      totalAttempts,
      totalFailures,
      unhealthyProviders,
    },
  }
}

export function providerModelHealthKey(provider, modelId) {
  return `${provider}:${String(modelId || '').toLowerCase()}`
}

/** True when provider/model is in cooldown or its circuit is open. */
export function isProviderHealthBlocked(health, provider, modelId) {
  if (!health) return false
  const providerStats = health.providers?.[provider]
  const modelStats = health.models?.[providerModelHealthKey(provider, modelId)]
  const cooldown = Math.max(Number(providerStats?.cooldownRemainingMs) || 0, Number(modelStats?.cooldownRemainingMs) || 0)
  return Boolean(providerStats?.circuitOpen || modelStats?.circuitOpen) || cooldown > 0
}

/** Health-based score delta for a candidate; neutral until at least 3 samples exist. */
export function adaptiveHealthAdjustment(health, provider, modelId) {
  if (!health) return { adjustment: 0, reason: '' }
  const providerStats = health.providers?.[provider]
  const modelStats = health.models?.[providerModelHealthKey(provider, modelId)]
  const stats = modelStats && modelStats.attempts >= 3
    ? modelStats
    : (providerStats && providerStats.attempts >= 3 ? providerStats : (modelStats?.attempts ? modelStats : providerStats))
  if (!stats || !stats.attempts || stats.attempts < 3) return { adjustment: 0, reason: '' }
  let adjustment = 0
  const reasons = []
  const failureRate = Number(stats.failureRate) || 0
  if (failureRate >= 0.5) {
    adjustment -= 45
    reasons.push('high failure rate')
  } else if (failureRate > 0.2) {
    adjustment -= 15
    reasons.push('elevated errors')
  } else if (Number(stats.successRate) >= 0.8) {
    adjustment += 8
  }
  if (typeof stats.avgLatencyMs === 'number') {
    if (stats.avgLatencyMs > 30000) {
      adjustment -= 12
      reasons.push('high latency')
    } else if (stats.avgLatencyMs > 0 && stats.avgLatencyMs < 5000) {
      adjustment += 4
    }
  }
  if (stats.qualitySamples >= 3 && typeof stats.avgQualityScore === 'number') {
    if (stats.avgQualityScore < 0.55) {
      adjustment -= 18
      reasons.push('low quality')
    } else if (stats.avgQualityScore >= 0.75) {
      adjustment += 8
    }
  }
  return { adjustment, reason: reasons.join(', ') }
}

/** Human-readable adaptive decision note appended to route reasoning. */
export function explainAdaptiveRouting(health, excluded = [], allBlocked = false, adjusted = []) {
  const parts = []
  const samples = Number(health?.summary?.totalAttempts) || 0
  if (excluded.length) {
    parts.push(`Adaptive health skipped ${excluded.map((x) => `${x.provider}/${x.modelId}`).join(', ')} (cooling).`)
  }
  if (allBlocked) parts.push('All compatible candidates are cooling; selected the least-degraded candidate.')
  if (adjusted.length) {
    const text = adjusted.map((x) => `${x.provider}/${x.modelId}: ${x.delta > 0 ? '+' : ''}${x.delta}`).join(', ')
    parts.push(`Health ranking applied from ${samples || 'observed'} outcome${samples === 1 ? '' : 's'} (${text}).`)
  } else if (samples) {
    parts.push(`Health ranking checked ${samples} recent outcome${samples === 1 ? '' : 's'}.`)
  }
  return parts.join(' ')
}

/** Convenience loader for callers that only have a provider list and cooldown getter. */
export async function loadAdaptiveHealthForProviders(providerKeys = [], getCooldown = () => 0, options = {}) {
  const cooldowns = Object.fromEntries(providerKeys.map((key) => [key, getCooldown(key)]))
  return await loadAdaptiveHealth({ ...options, cooldowns })
}

/** Load durable history + failure journal and build a fresh adaptive health snapshot. */
export async function loadAdaptiveHealth({
  entries,
  failureEvents,
  cooldowns = {},
  now = Date.now(),
  windowMs = DEFAULT_HEALTH_WINDOW_MS,
  path,
} = {}) {
  const historyEntries = Array.isArray(entries) ? entries : await readHistory()
  const failures = Array.isArray(failureEvents) ? failureEvents : readProviderFailureEvents({ path })
  return buildAdaptiveHealth({ entries: historyEntries, failureEvents: failures, cooldowns, now, windowMs })
}
