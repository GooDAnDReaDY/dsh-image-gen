// lib/generation-cache.js
// Content-addressed disk cache for image generations with LRU eviction (#170, #609)

import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, unlinkSync, readdirSync } from 'node:fs'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { computeGenerationHash } from './provider-utils.js'

const DEFAULT_CACHE_MAX_BYTES = 500 * 1024 * 1024 // 500 MB

// In-Memory L1 LRU cache bounded by bytes (not only by entry count) for
// sub-millisecond retrieval without risking unbounded RSS growth (#609).
const L1_MAX_BYTES = 192 * 1024 * 1024 // 192 MB
const L1_MAX_ENTRIES = 64
const L1_CACHE = new Map()
let l1MaxBytes = L1_MAX_BYTES
let l1Bytes = 0

function entryByteSize(entry) {
  return entry && entry.bytes ? entry.bytes.length : 0
}

function evictFromL1(hash) {
  const existing = L1_CACHE.get(hash)
  if (!existing) return
  l1Bytes = Math.max(0, l1Bytes - entryByteSize(existing))
  L1_CACHE.delete(hash)
}

function getFromL1(hash) {
  if (!L1_CACHE.has(hash)) return null
  const entry = L1_CACHE.get(hash)
  L1_CACHE.delete(hash)
  L1_CACHE.set(hash, entry) // refresh LRU order
  return entry
}

function setToL1(hash, entry) {
  evictFromL1(hash)
  const size = entryByteSize(entry)
  // An entry larger than the whole L1 budget stays disk-only.
  if (size > l1MaxBytes) return
  while (L1_CACHE.size > 0 && (l1Bytes + size > l1MaxBytes || L1_CACHE.size >= L1_MAX_ENTRIES)) {
    const oldestKey = L1_CACHE.keys().next().value
    if (oldestKey === undefined) break
    evictFromL1(oldestKey)
  }
  L1_CACHE.set(hash, entry)
  l1Bytes += size
}

/** @internal — test helper: shrink the L1 byte budget so eviction is observable. */
export function setL1CacheLimitForTests(maxBytes) {
  const n = Number(maxBytes)
  l1MaxBytes = Number.isFinite(n) && n > 0 ? n : L1_MAX_BYTES
  for (const key of [...L1_CACHE.keys()]) evictFromL1(key)
}

/** @internal — test helper: restore the production L1 byte budget. */
export function resetL1CacheLimitForTests() {
  setL1CacheLimitForTests(L1_MAX_BYTES)
}

/** @internal — inspection helper for L1 byte accounting. */
export function getL1CacheStats() {
  return { entries: L1_CACHE.size, bytes: l1Bytes, maxBytes: l1MaxBytes }
}

/**
 * #609: single cache-key builder used by BOTH the read path (generate_image
 * checkCache) and the write path (saveGeneratedImageArtifact). Any identity
 * field added here is therefore hashed consistently on both sides.
 */
export function buildGenerationCacheKey(params = {}) {
  return computeGenerationHash(params)
}

/**
 * #609: maps a generation request onto the canonical cache-key fields.
 * Read and write call sites must both go through this function so steps,
 * guidance, model, loras, reference_strength, watermark and size/customSize
 * can never diverge between lookup and storage.
 */
export function buildGenerationCacheKeyFromRequest({
  args = {},
  cfg = {},
  provider,
  model,
  prompt,
  seed,
  source,
  mask,
  resolvedFaceRef,
  resolvedRefImage,
  guidanceScale,
} = {}) {
  const refBytes = (resolvedRefImage && resolvedRefImage.bytes)
    || (resolvedFaceRef && resolvedFaceRef.bytes)
    || args.reference_images
    || args.reference_image
  return buildGenerationCacheKey({
    provider,
    model,
    prompt,
    seed,
    size: args.aspect_ratio ? 'custom' : (args.image_size || cfg.defaultSize),
    customSize: cfg.customSize || '',
    style: args.style,
    stylePreset: (args.style_preset !== undefined && args.style_preset !== null && args.style_preset !== '')
      ? args.style_preset
      : (cfg.stylePreset || cfg.defaultStylePreset),
    format: args.output_format || cfg.defaultFormat || 'png',
    aspectRatio: args.aspect_ratio || cfg.defaultAspectRatio,
    negativePrompt: args.negative_prompt || cfg.negativePrompt,
    quality: args.quality,
    strength: args.strength,
    steps: args.steps,
    samplerName: args.sampler_name,
    guidanceScale: guidanceScale ?? args.guidance_scale ?? cfg.guidanceScale,
    referenceStrength: args.reference_strength,
    loras: args.loras,
    watermark: args.watermark || cfg.watermark || 'default',
    sourceImage: source && source.bytes ? source.bytes : (args.image || args.source_image),
    maskImage: mask && mask.bytes ? mask.bytes : (args.mask_image || args.mask),
    reference: refBytes,
  })
}

function getCacheDir() {
  const base = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(base, 'cache', 'image-gen')
}

/**
 * Looks up an identical previous generation in content-addressed disk cache.
 *
 * @param {string} hash - Deterministic sha256 hash
 * @param {Object} [options]
 * @param {boolean} [options.force=false] - If true, bypass cache
 * @returns {Object|null} Cached entry { bytes, mediaType, meta } or null
 */
export function getCachedGeneration(hash, { force = false } = {}) {
  if (force || !hash) return null

  const l1Hit = getFromL1(hash)
  if (l1Hit) return l1Hit

  const dir = getCacheDir()
  const metaPath = join(dir, `${hash}.json`)
  const dataPath = join(dir, `${hash}.bin`)

  if (!existsSync(metaPath) || !existsSync(dataPath)) return null

  try {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
    const bytes = readFileSync(dataPath)

    // Touch meta file for LRU update in isolated block
    try {
      meta.lastAccessed = Date.now()
      writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8')
    } catch (err) { if (err) { /* best-effort */ }
      // Non-fatal touch failure: still return valid cache entry
    }

    const cachedEntry = {
      bytes,
      mediaType: meta.mediaType || 'image/png',
      width: meta.width,
      height: meta.height,
      seed: meta.seed,
      meta,
    }
    setToL1(hash, cachedEntry)
    return cachedEntry
  } catch {
    return null
  }
}

/**
 * Stores a generation result in content-addressed cache and performs LRU pruning if needed.
 * Disk writes go through writeFileAtomic so a crash can never leave a half-written
 * `.json`/`.bin` pair that a later read would treat as valid (#609).
 */
export async function setCachedGeneration(hash, { bytes, mediaType = 'image/png', width, height, seed, meta = {} } = {}, maxBytes = DEFAULT_CACHE_MAX_BYTES) {
  if (!hash || !bytes) return

  const dir = getCacheDir()
  const metaPath = join(dir, `${hash}.json`)
  const dataPath = join(dir, `${hash}.bin`)
  const binBuf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)

  const cacheMeta = {
    ...meta,
    hash,
    mediaType,
    width,
    height,
    seed,
    sizeBytes: binBuf.length,
    createdAt: Date.now(),
    lastAccessed: Date.now(),
  }

  // Populate L1 synchronously so immediate reads (and sync tests) hit memory,
  // then commit the durable copy atomically.
  setToL1(hash, {
    bytes: binBuf,
    mediaType,
    width,
    height,
    seed,
    meta: cacheMeta,
  })

  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    await writeFileAtomic(metaPath, JSON.stringify(cacheMeta, null, 2), { mode: 0o600, dirMode: 0o700 })
    await writeFileAtomic(dataPath, binBuf, { mode: 0o600, dirMode: 0o700 })
  } catch {
    // Non-fatal write failure: the L1 copy stays valid for this process.
    return
  }

  pruneCacheToLimit(maxBytes)
}

/**
 * Prunes the cache directory down to maxBytes using LRU (least recently accessed).
 */
export function pruneCacheToLimit(maxBytes = DEFAULT_CACHE_MAX_BYTES) {
  const dir = getCacheDir()
  if (!existsSync(dir)) return

  try {
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'))
    const entries = []
    let totalSize = 0

    for (const file of files) {
      const metaPath = join(dir, file)
      const stem = file.slice(0, -5)
      const dataPath = join(dir, `${stem}.bin`)
      try {
        const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
        const binStat = existsSync(dataPath) ? statSync(dataPath) : { size: 0 }
        const size = binStat.size + statSync(metaPath).size
        totalSize += size
        entries.push({
          stem,
          metaPath,
          dataPath,
          size,
          lastAccessed: meta.lastAccessed || meta.createdAt || 0,
        })
      } catch (err) { if (err) { /* best-effort */ } /* entry meta unreadable; skip */ }
    }

    if (totalSize <= maxBytes) return

    // Sort by lastAccessed ascending (oldest first)
    entries.sort((a, b) => a.lastAccessed - b.lastAccessed)

    for (const entry of entries) {
      if (totalSize <= maxBytes) break
      try {
        if (existsSync(entry.metaPath)) unlinkSync(entry.metaPath)
        if (existsSync(entry.dataPath)) unlinkSync(entry.dataPath)
        totalSize -= entry.size
      } catch (err) { if (err) { /* best-effort */ } /* entry unlink failed; skip */ }
    }
  } catch (err) { if (err) { /* best-effort */ } /* cache dir unreadable; prune skipped */ }
}
