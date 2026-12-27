import sharp from 'sharp'
import { sanitizeErrorAndLogs, assertSafeResolvedDownloadUrl, usesDefaultFetch } from './security.js'
// lib/provider-utils.js
// Shared provider utilities and size/format constants extracted from providers.js (#239)

/** #560: hard cap for provider output image downloads */
export const PROVIDER_DOWNLOAD_MAX_BYTES = 100 * 1024 * 1024

/**
 * #607: bounded network phases for every direct provider request.
 * Each caller signal is combined with the phase timeout; overrides may be
 * supplied through `cfg.fetchTimeouts` ({ submit, poll, download, upload }).
 */
export const FETCH_TIMEOUT_MS = Object.freeze({
  submit: 60_000,
  poll: 30_000,
  download: 120_000,
  upload: 120_000,
})

/** Honest, distinguishable timeout error for provider HTTP calls (#607). */
export class FetchTimeoutError extends Error {
  constructor(label, timeoutMs) {
    super(`${label} timed out after ${timeoutMs} ms`)
    this.name = 'FetchTimeoutError'
    this.code = 'FETCH_TIMEOUT'
    this.timeoutMs = timeoutMs
  }
}

/** Resolves per-phase fetch timeouts, honoring optional `cfg.fetchTimeouts` overrides. */
export function resolveFetchTimeouts(cfg = {}) {
  const overrides = cfg && typeof cfg.fetchTimeouts === 'object' && cfg.fetchTimeouts ? cfg.fetchTimeouts : {}
  const pick = (value, fallback) => {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? n : fallback
  }
  return {
    submit: pick(overrides.submit, FETCH_TIMEOUT_MS.submit),
    poll: pick(overrides.poll, FETCH_TIMEOUT_MS.poll),
    download: pick(overrides.download, FETCH_TIMEOUT_MS.download),
    upload: pick(overrides.upload, FETCH_TIMEOUT_MS.upload),
  }
}

/**
 * #607: fetch with a hard phase timeout. The timeout aborts the underlying
 * request and rejects with FetchTimeoutError even if the injected fetch
 * implementation ignores AbortSignal. Caller cancellation stays a real abort:
 * it is raced separately, so an uncooperative fetch stub cannot hang a caller.
 *
 * @param {Function} fetchImpl injected fetch implementation
 * @param {string} url
 * @param {object} [init] standard fetch init (its signal is combined with the timeout)
 * @param {{ timeoutMs?: number, label?: string }} [options]
 */
export async function fetchWithTimeout(fetchImpl, url, init = {}, { timeoutMs = FETCH_TIMEOUT_MS.submit, label = 'Provider request' } = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchWithTimeout requires a fetch implementation')
  const parentSignal = init?.signal || null
  if (parentSignal?.aborted) throw createAbortError(`${label} cancelled`)

  const bounded = Number(timeoutMs) > 0
  const controller = bounded ? new AbortController() : null
  const effectiveSignal = controller ? controller.signal : parentSignal

  let timer = null
  let onParentAbort = null
  const races = [
    Promise.resolve().then(() => fetchImpl(url, { ...(init || {}), ...(effectiveSignal ? { signal: effectiveSignal } : {}) })),
  ]

  if (bounded) {
    races.push(new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        const err = new FetchTimeoutError(label, Number(timeoutMs))
        reject(err)
        try { controller.abort(err) } catch (err) { if (err) { /* best-effort */ } /* abort already settled */ }
      }, Number(timeoutMs))
    }))
  }

  if (parentSignal) {
    races.push(new Promise((_resolve, reject) => {
      onParentAbort = () => {
        const reason = parentSignal.reason instanceof Error
          ? parentSignal.reason
          : createAbortError(`${label} cancelled`)
        reject(reason)
        try { controller?.abort(reason) } catch (err) { if (err) { /* best-effort */ } /* abort already settled */ }
      }
      if (parentSignal.aborted) onParentAbort()
      else parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }))
  }

  try {
    return await Promise.race(races)
  } finally {
    if (timer) clearTimeout(timer)
    if (parentSignal && onParentAbort) parentSignal.removeEventListener?.('abort', onParentAbort)
  }
}

/**
 * #608: abort-aware delay used by polling loops. Registers exactly one abort
 * listener per sleep and always removes it, so long generations cannot leak
 * listeners onto a session-wide signal.
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 */
export function abortableDelay(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    let timer = null
    const finish = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      signal?.removeEventListener?.('abort', finish)
      resolve()
    }
    timer = setTimeout(finish, Math.max(0, Number(ms) || 0))
    if (signal) {
      signal.addEventListener?.('abort', finish, { once: true })
      if (signal.aborted) finish()
    }
  })
}

const MAX_DOWNLOAD_REDIRECTS = 3

function createAbortRejection(signal, fallbackMessage) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  return createAbortError(fallbackMessage)
}

function raceWithAbort(promise, signal, fallbackMessage = 'Provider image download cancelled') {
  const pending = Promise.resolve(promise)
  if (!signal) return pending
  if (signal.aborted) return Promise.reject(createAbortRejection(signal, fallbackMessage))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(createAbortRejection(signal, fallbackMessage))
    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

function bytesLimitError(bytes, maxBytes) {
  return new Error(`Generated image too large (${(bytes / (1024 * 1024)).toFixed(1)} MB); limit is ${(maxBytes / (1024 * 1024)).toFixed(0)} MB`)
}

async function readBodyWithLimit(res, maxBytes, signal) {
  const declared = Number(res.headers?.get?.('content-length') || 0)
  if (declared > maxBytes) {
    throw bytesLimitError(declared, maxBytes)
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await raceWithAbort(reader.read(), signal)
        if (done) break
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
        total += chunk.length
        if (total > maxBytes) {
          try { await reader.cancel() } catch (err) { if (err) { /* best-effort */ } /* stream already closed */ }
          throw bytesLimitError(total, maxBytes)
        }
        chunks.push(chunk)
      }
    } catch (err) {
      try { await reader.cancel() } catch (err) { if (err) { /* best-effort */ } /* stream already closed */ }
      throw err
    } finally {
      try { reader.releaseLock?.() } catch (err) { if (err) { /* best-effort */ } /* lock already released */ }
    }
    return Buffer.concat(chunks, total)
  }
  if (typeof res.arrayBuffer === 'function') {
    const buf = Buffer.from(await raceWithAbort(res.arrayBuffer(), signal))
    if (buf.length > maxBytes) {
      throw bytesLimitError(buf.length, maxBytes)
    }
    return buf
  }
  throw new Error('Generated image response has no readable body')
}

function createDeadlineController({ parentSignal, timeoutMs, label }) {
  const controller = new AbortController()
  const bounded = Number(timeoutMs) > 0
  let timer = null
  const abortFromParent = () => {
    try { controller.abort(createAbortRejection(parentSignal, `${label} cancelled`)) } catch (err) { if (err) { /* best-effort */ } /* already aborted */ }
  }
  if (parentSignal) {
    if (parentSignal.aborted) abortFromParent()
    else parentSignal.addEventListener('abort', abortFromParent, { once: true })
  }
  if (bounded) {
    timer = setTimeout(() => {
      try { controller.abort(new FetchTimeoutError(label, Number(timeoutMs))) } catch (err) { if (err) { /* best-effort */ } /* already aborted */ }
    }, Number(timeoutMs))
  }
  return {
    controller,
    cleanup() {
      if (timer) clearTimeout(timer)
      if (parentSignal) parentSignal.removeEventListener?.('abort', abortFromParent)
    },
  }
}

/**
 * #560/#644/#651: SSRF-guarded download of a provider-returned image URL.
 * Validates scheme/credentials/metadata/link-local/unspecified (always) and
 * loopback/private-LAN (unless allowPrivate), resolves DNS for real hosts,
 * follows redirects manually with per-hop validation, keeps the timeout active
 * through the body read and enforces streaming size caps.
 *
 * @param {Function} fetchImpl injected fetch implementation
 * @param {string} url provider-returned download URL
 * @param {{ allowPrivate?: boolean, headers?: object, signal?: AbortSignal, maxBytes?: number, timeoutMs?: number, lookup?: Function|false }} [options]
 * @returns {Promise<{ bytes: Buffer, res: object }>}
 */
export async function downloadProviderImage(fetchImpl, url, {
  allowPrivate = false,
  headers = undefined,
  signal = undefined,
  maxBytes = PROVIDER_DOWNLOAD_MAX_BYTES,
  timeoutMs = FETCH_TIMEOUT_MS.download,
  lookup = undefined,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('downloadProviderImage requires a fetch implementation')
  const label = 'Provider image download'
  // Production uses the real global fetch and always resolves DNS. Tests/embeddings
  // that inject a stub fetch keep working without DNS unless they pass `lookup`.
  const effectiveLookup = lookup !== undefined
    ? lookup
    : (usesDefaultFetch(fetchImpl) ? undefined : false)
  const validateUrl = (candidate) => assertSafeResolvedDownloadUrl(candidate, {
    allowPrivate,
    field: 'provider download url',
    lookup: effectiveLookup,
  })

  const deadline = createDeadlineController({ parentSignal: signal, timeoutMs, label })
  const { controller } = deadline
  try {
    let currentUrl = await validateUrl(url)
    let res = null
    for (let hop = 0; hop <= MAX_DOWNLOAD_REDIRECTS; hop++) {
      let hopRes
      try {
        hopRes = await raceWithAbort(
          Promise.resolve().then(() => fetchImpl(currentUrl, { headers, signal: controller.signal, redirect: 'manual' })),
          controller.signal,
        )
      } catch (err) {
        if (err instanceof FetchTimeoutError) throw err
        if (controller.signal.aborted) throw createAbortRejection(controller.signal, `${label} cancelled`)
        throw new Error(`Failed to download generated image "${currentUrl}": ${err?.message || err}`)
      }
      if (hopRes && hopRes.status >= 300 && hopRes.status < 400) {
        const location = hopRes.headers?.get?.('location')
        try { await hopRes.body?.cancel?.() } catch (err) { if (err) { /* best-effort */ } /* redirect body not consumed */ }
        if (!location) {
          throw new Error(`Failed to download generated image (redirect without Location from "${currentUrl}")`)
        }
        if (hop === MAX_DOWNLOAD_REDIRECTS) {
          throw new Error(`Failed to download generated image (exceeded ${MAX_DOWNLOAD_REDIRECTS} redirects)`)
        }
        currentUrl = await validateUrl(new URL(location, currentUrl).href)
        continue
      }
      res = hopRes
      break
    }
    if (!res || !res.ok) {
      throw new Error(`Failed to download generated image (HTTP ${res ? res.status : 'unknown'})`)
    }
    const bytes = await readBodyWithLimit(res, maxBytes, controller.signal)
    return { bytes, res }
  } catch (err) {
    if (err instanceof FetchTimeoutError) throw err
    if (controller.signal.aborted) throw createAbortRejection(controller.signal, `${label} cancelled`)
    throw err
  } finally {
    deadline.cleanup()
  }
}

export function resolveApiKeyCandidates(ref) {
  if (!ref) return []
  const candidates = [ref]
  if (ref === 'FAL_API_KEY') candidates.push('FAL_KEY')
  else if (ref === 'FAL_KEY') candidates.push('FAL_API_KEY')
  return candidates
}


export const PROVIDER_MAX_COUNTS = {
  fal: 4,
  replicate: 4,
  custom: 10,
  seedream: 10,
  gemini: 4,
  codex: 1,
  grok: 1,
  local: 4,
}

export function normalizeCount(count, max = 4) {
  const n = Math.floor(Number(count))
  if (!Number.isFinite(n)) return 1
  return Math.max(1, Math.min(max, n))
}

/** @internal — test helper for validating provider count limits */
export function clampProviderCount(provider, count) {
  const max = PROVIDER_MAX_COUNTS[provider] || 4
  return normalizeCount(count, max)
}

export function buildEndpointUrl(baseURL, pathSuffix) {
  const base = String(baseURL || '').trim().replace(/\/+$/, '')
  const suffix = String(pathSuffix || '').trim().replace(/^\/+/, '')
  return `${base}/${suffix}`
}

/** @internal — test helper for abort signal simulation */
export function createAbortError(message = 'Image generation cancelled') {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}


/** Decodes image to raw grayscale pixel buffer and computes sharpness and entropy (#371). */
export async function estimateSharpnessAndVariance(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || [])
  if (!buf || buf.length < 8) {
    return { score: 0, passed: false, isBlank: true, reason: 'Empty or corrupt image buffer' }
  }

  let data, width, height
  try {
    const decoded = await sharp(buf).grayscale().raw().toBuffer({ resolveWithObject: true })
    data = decoded.data
    width = decoded.info.width
    height = decoded.info.height
  } catch (err) {
    return { score: 0, passed: false, isBlank: true, reason: 'Unsupported or corrupt image data' }
  }

  if (!data || data.length === 0) {
    return { score: 0, passed: false, isBlank: true, reason: 'Empty or corrupt image buffer' }
  }

  let sum = 0
  let sumSq = 0
  let min = 255
  let max = 0
  const totalPixels = data.length
  for (let i = 0; i < totalPixels; i++) {
    const v = data[i]
    sum += v
    sumSq += v * v
    if (v < min) min = v
    if (v > max) max = v
  }
  const mean = sum / totalPixels
  const variance = Math.max(0, (sumSq / totalPixels) - (mean * mean))

  // If pixel variance is negligible, image is blank or solid monochrome
  if (max === min || variance < 2) {
    return {
      score: 0.1,
      passed: false,
      isBlank: true,
      reason: 'Image appears blank or solid monochrome',
      variance: +variance.toFixed(2),
      width,
      height,
    }
  }

  let diffSum = 0
  let diffCount = 0
  if (width > 1) {
    for (let y = 0; y < height; y++) {
      const row = y * width
      for (let x = 0; x < width - 1; x++) {
        diffSum += Math.abs(data[row + x] - data[row + x + 1])
        diffCount++
      }
    }
  }
  if (height > 1) {
    for (let y = 0; y < height - 1; y++) {
      const row = y * width
      const nextRow = (y + 1) * width
      for (let x = 0; x < width; x++) {
        diffSum += Math.abs(data[row + x] - data[nextRow + x])
        diffCount++
      }
    }
  }
  const avgDiff = diffCount > 0 ? diffSum / diffCount : 0
  const score = Math.min(0.98, Math.max(0.3, +(0.5 + Math.min(1, avgDiff / 32) * 0.48).toFixed(2)))

  return {
    score,
    passed: score >= 0.5 && variance >= 2,
    isBlank: false,
    avgDiff: +avgDiff.toFixed(2),
    variance: +variance.toFixed(2),
    width,
    height,
  }
}

/** Adaptive color palette quantizer for SVG vectorization. */
export function quantizePalette(colorMode = 'color', paletteSize = 16) {
  if (colorMode === 'binary') return ['#000000', '#ffffff']
  if (colorMode === 'grayscale') return ['#000000', '#444444', '#888888', '#cccccc', '#ffffff']
  // Standard vibrant UI vector palette
  return [
    '#000000', '#ffffff', '#e11d48', '#2563eb',
    '#16a34a', '#ca8a04', '#9333ea', '#0891b2',
    '#475569', '#64748b', '#94a3b8', '#cbd5e1'
  ].slice(0, Math.max(2, paletteSize))
}


/** Format parameters in standard Automatic1111 / ComfyUI text format for drag-and-drop support. */
export function formatA1111Parameters(metadata = {}) {
  if (typeof metadata === 'string') return metadata
  const prompt = metadata.prompt || ''
  const neg = metadata.negative_prompt || metadata.negativePrompt || ''
  const seed = metadata.seed ?? ''
  const size = metadata.size || (metadata.width && metadata.height ? `${metadata.width}x${metadata.height}` : '1024x1024')
  const model = metadata.model || metadata.provider || ''
  const steps = metadata.steps || 20
  const cfg = metadata.cfg_scale || metadata.guidance_scale || 7
  const sampler = metadata.sampler_name || metadata.sampler || 'Euler'

  let out = prompt
  if (neg) out += `\nNegative prompt: ${neg}`
  out += `\nSteps: ${steps}, Sampler: ${sampler}, CFG scale: ${cfg}, Seed: ${seed}, Size: ${size}, Model: ${model}`
  const ref = metadata.reference_image || metadata.referenceImage
  if (ref) {
    const refStr = metadata.reference_strength ?? metadata.referenceStrength ?? ''
    out += `, Reference: ${ref}${refStr !== '' ? ` (strength ${refStr})` : ''}`
  }
  return out
}


import { createHash } from 'node:crypto'

/** Deterministic sha256 hash for image generation caching. */
/**
 * Deterministic sha256 hash for image generation caching (#170, #357).
 * Incorporates full provider job identity: provider, model, prompt, seed, size,
 * custom size, style, format, aspect ratio, negative prompt, quality, strength,
 * steps, sampler, guidance, loras, reference strength, watermark, and
 * source/mask/reference image content hashes.
 */
export function computeGenerationHash({
  provider,
  model,
  prompt,
  seed,
  size,
  customSize,
  style,
  stylePreset,
  format,
  aspectRatio,
  negativePrompt,
  quality,
  strength,
  sourceImage,
  maskImage,
  reference,
  steps,
  samplerName,
  guidanceScale,
  referenceStrength,
  loras,
  watermark,
} = {}) {
  const hashContent = (item) => {
    if (!item) return ''
    if (Buffer.isBuffer(item)) return createHash('sha256').update(item).digest('hex')
    if (typeof item === 'object' && item.bytes) {
      const b = Buffer.isBuffer(item.bytes) ? item.bytes : Buffer.from(item.bytes)
      return createHash('sha256').update(b).digest('hex')
    }
    if (Array.isArray(item)) {
      return item.map(hashContent).filter(Boolean).join(',')
    }
    return String(item).trim()
  }

  // LoRA order affects the applied weights, so keep array order in the hash.
  const hashLoras = (list) => {
    if (!Array.isArray(list) || list.length === 0) return ''
    return list.map((lora) => {
      const path = String(lora?.path || lora?.url || lora?.lora || '').trim().toLowerCase()
      const scale = typeof lora?.scale === 'number' ? lora.scale : 1.0
      return `${path}@${scale}`
    }).join(',')
  }

  const norm = [
    'v3', // namespace versioning (#357, #609: loras/referenceStrength/watermark/customSize)
    String(provider || '').trim().toLowerCase(),
    String(model || '').trim().toLowerCase(),
    String(prompt || '').trim(),
    String(seed ?? ''),
    String(size || '').trim().toLowerCase(),
    String(customSize || '').trim().toLowerCase(),
    String(style || '').trim().toLowerCase(),
    String(stylePreset || '').trim().toLowerCase(),
    String(format || '').trim().toLowerCase(),
    String(aspectRatio || '').trim().toLowerCase(),
    String(negativePrompt || '').trim(),
    String(quality || '').trim().toLowerCase(),
    strength !== undefined && strength !== null ? String(strength) : '',
    steps !== undefined && steps !== null ? String(steps) : '',
    samplerName ? String(samplerName).trim().toLowerCase() : '',
    guidanceScale !== undefined && guidanceScale !== null ? String(guidanceScale) : '',
    referenceStrength !== undefined && referenceStrength !== null ? String(referenceStrength) : '',
    hashLoras(loras),
    watermark !== undefined && watermark !== null ? String(watermark).trim().toLowerCase() : '',
    hashContent(sourceImage),
    hashContent(maskImage),
    hashContent(reference),
  ].join('|')
  return createHash('sha256').update(norm).digest('hex')
}

// Image generation provider implementations.
//
// A provider receives a generation job and returns finished image bytes. Everything
// that follows (attachments, workspace files, links, card rendering) is shared
// across all providers and lives in index.js.
//
// Network is injected via fetchImpl and keys via resolveKey, enabling fully isolated unit tests.

export const PROVIDER_KEYS = ['fal', 'custom', 'codex', 'grok', 'local', 'seedream', 'gemini', 'replicate']

/** Clamp count from tool arguments to range 1..4. */
/** Provider fallback ordering: primary provider first, followed by PROVIDER_KEYS. */
export function fallbackOrder(primary) {
  return [primary, ...PROVIDER_KEYS.filter((k) => k !== primary)]
}

/**
 * Iterates through candidate generators, returning the first successful result.
 * Throws an aggregate error if all candidates fail.
 * @param generators - array of (key, seed) => Promise<generated> functions.
 * @param order - candidate key evaluation order.
 */

/** Calculate exponential backoff delay with jitter. */
export function calculateBackoff(attempt, baseInterval = 500, maxInterval = 5000, jitterFactor = 0.2) {
  const exp = Math.min(maxInterval, baseInterval * Math.pow(1.3, attempt))
  const jitter = exp * jitterFactor * (Math.random() * 2 - 1)
  return Math.max(100, Math.floor(exp + jitter))
}

/** Check if an error is a fatal client error that should NOT be cascaded to other providers. */
export function isFatalClientError(error) {
  const msg = (error?.message || String(error || '')).toLowerCase()
  return (
    msg.includes('content policy') ||
    msg.includes('safety system') ||
    msg.includes('nsfw') ||
    msg.includes('moderation') ||
    msg.includes('bad request (http 400') ||
    msg.includes('invalid_prompt') ||
    msg.includes('prompt is required') ||
    msg.includes('unsupported image format') ||
    msg.includes('402 payment required') ||
    msg.includes('insufficient_quota') ||
    msg.includes('insufficient credits') ||
    msg.includes('exceeded your current quota') ||
    msg.includes('balance is insufficient')
  )
}

/**
 * Safely extract a human-readable message from any error, object, or response.
 * Completely eliminates "[object Object]" and prevents duplicate provider prefixes (e.g. "codex: codex: ...").
 */
export function formatErrorMessage(e, providerKey = '') {
  if (e === null || e === undefined) {
    return providerKey ? `${providerKey}: unknown error` : 'unknown error'
  }

  let msg = ''
  if (typeof e === 'string') {
    msg = e
  } else if (typeof e === 'object') {
    if (typeof e.message === 'string' && e.message && e.message !== '[object Object]') {
      msg = e.message
    } else if (typeof e.detail === 'string' && e.detail) {
      msg = e.detail
    } else if (e.error) {
      if (typeof e.error === 'string') msg = e.error
      else if (typeof e.error.message === 'string') msg = e.error.message
      else if (typeof e.error.detail === 'string') msg = e.error.detail
      else {
        try { msg = JSON.stringify(e.error) } catch { msg = String(e.error) }
      }
    } else if (typeof e.statusText === 'string' && e.statusText) {
      msg = `HTTP ${e.status || ''} ${e.statusText}`.trim()
    } else if (typeof e.cause === 'string') {
      msg = e.cause
    } else if (e.cause && typeof e.cause.message === 'string') {
      msg = e.cause.message
    }

    if (!msg || msg === '[object Object]') {
      try {
        const json = JSON.stringify(e)
        if (json && json !== '{}') {
          msg = json.slice(0, 500)
        }
      } catch (err) { if (err) { /* best-effort */ } /* response body not JSON; use raw text */ }
    }

    if (!msg || msg === '[object Object]') {
      const keys = Object.getOwnPropertyNames(e)
      if (keys.length) {
        msg = `error [${keys.join(', ')}]`
      } else {
        msg = String(e)
      }
    }
  } else {
    msg = String(e)
  }

  msg = String(msg || 'unknown error').trim()

  if (providerKey) {
    const prefixRegex = new RegExp(`^${providerKey}\\s*:\\s*`, 'i')
    while (prefixRegex.test(msg)) {
      msg = msg.replace(prefixRegex, '').trim()
    }
  }

  if (!msg || msg === '[object Object]') {
    msg = 'unknown error object'
  } else if (msg.includes('[object Object]')) {
    msg = msg.replace(/\[object Object\]/g, 'unknown error object').trim()
  }

  const sanitized = sanitizeErrorAndLogs(msg)
  if (providerKey) {
    return `${providerKey}: ${sanitized}`
  }

  return sanitized
}

export function resolveSubscriptionSize(size, aspectPixels, aspectRatio) {
  if (size && SUBSCRIPTION_SIZES[size]) {
    return SUBSCRIPTION_SIZES[size]
  }
  const ratio = String(aspectRatio || '').trim()
  if (ratio === '16:9' || ratio === '3:2' || ratio === '4:3') {
    return '1536x1024'
  }
  if (ratio === '9:16' || ratio === '2:3' || ratio === '3:4') {
    return '1024x1536'
  }
  if (ratio === '1:1') {
    return '1024x1024'
  }
  if (Array.isArray(aspectPixels) && aspectPixels.length === 2) {
    const [w, h] = aspectPixels
    if (w > h) return '1536x1024'
    if (h > w) return '1024x1536'
    return '1024x1024'
  }
  return '1024x1024'
}

export const SUBSCRIPTION_SIZES = {
  square_hd: '1024x1024',
  square: '1024x1024',
  portrait_4_3: '1024x1536',
  portrait_16_9: '1024x1536',
  landscape_4_3: '1536x1024',
  landscape_16_9: '1536x1024',
}

/** Image sizes accepted by fal-ai/flux-2/klein (and most FAL flux models). */
export const IMAGE_SIZES = [
  'square_hd',
  'square',
  'portrait_4_3',
  'portrait_16_9',
  'landscape_4_3',
  'landscape_16_9',
]

/** Output formats accepted by the model. */
export const OUTPUT_FORMATS = ['png', 'jpeg', 'webp']

// Named sizes are a unified abstraction across all providers.
// FAL accepts named identifiers; OpenAI-compatible gateways require WxH resolution.
export const SIZE_PIXELS = {
  square_hd: '1024x1024',
  square: '512x512',
  portrait_4_3: '768x1024',
  portrait_16_9: '576x1024',
  landscape_4_3: '1024x768',
  landscape_16_9: '1024x576',
}

/** Normalize a raw key into a FAL `Authorization: Key <key>` value. */
