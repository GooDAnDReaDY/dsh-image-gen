// lib/productionize-helpers.js — deterministic asset-pack primitives for productionize_image (#637).
// Keeps resolution/format rules, encoding, hashing and manifest assembly outside the tool
// definition so the pipeline stays testable and the tool file stays declarative.

import { createHash } from 'node:crypto'
import path from 'node:path'
import sharp from 'sharp'

/** Default responsive width ladder for production asset packs. */
export const PRODUCTIONIZE_DEFAULT_WIDTHS = [320, 640, 1024, 1920]
/** Default output formats: alpha-preserving formats only. */
export const PRODUCTIONIZE_DEFAULT_FORMATS = ['png', 'webp']
/** Default lossy quality used for WebP/JPEG variants. */
export const PRODUCTIONIZE_DEFAULT_QUALITY = 82
/** Supported raster output formats. */
export const PRODUCTIONIZE_FORMATS = ['png', 'webp', 'jpeg']
/** Upper bound for a single variant width (defensive). */
export const PRODUCTIONIZE_MAX_WIDTH = 8192
/** Upper bound for the number of distinct widths per call (defensive). */
export const PRODUCTIONIZE_MAX_WIDTHS = 12

const FORMAT_EXTENSION = { png: 'png', webp: 'webp', jpeg: 'jpg' }
const FORMAT_MEDIA_TYPE = { png: 'image/png', webp: 'image/webp', jpeg: 'image/jpeg' }

/**
 * Parses the ai_upscale parameter. Accepts false/off, true (2x), 2, 4,
 * and their string forms because model-generated tool arguments are often strings.
 *
 * @param {unknown} value
 * @returns {0|2|4} 0 when no AI upscale is requested
 * @throws {Error} for any other factor
 */
export function parseAiUpscale(value) {
  if (value === undefined || value === null || value === false || value === '' || value === 'false') return 0
  if (value === true || value === 'true') return 2
  const factor = Number(value)
  if (factor === 2 || factor === 4) return factor
  throw new Error('ai_upscale must be false, true (2x), 2, or 4')
}

/**
 * Normalizes the requested width ladder.
 *
 * Widths above the current bitmap width are dropped so local Sharp work never
 * upscales (AI upscaling is an explicit, separately billed step). When every
 * requested width exceeds the source, one variant at the source width is kept
 * so the call still produces output instead of an empty pack.
 *
 * @param {unknown} rawWidths
 * @param {number} sourceWidth current (post-AI-step) bitmap width
 * @returns {number[]} ascending unique widths
 */
export function normalizeWidths(rawWidths, sourceWidth) {
  const input = Array.isArray(rawWidths) ? rawWidths : PRODUCTIONIZE_DEFAULT_WIDTHS
  const parsed = []
  for (const raw of input) {
    const value = Math.floor(Number(raw))
    if (!Number.isFinite(value) || value <= 0) continue
    parsed.push(Math.min(value, PRODUCTIONIZE_MAX_WIDTH))
  }

  let widths = [...new Set(parsed)].sort((a, b) => a - b).slice(0, PRODUCTIONIZE_MAX_WIDTHS)
  const limit = Math.floor(Number(sourceWidth)) || 0
  if (limit > 0) {
    const allowed = widths.filter((width) => width <= limit)
    widths = allowed.length > 0 ? allowed : [Math.min(limit, PRODUCTIONIZE_MAX_WIDTH)]
  }
  if (widths.length === 0) {
    widths = limit > 0 ? [Math.min(limit, PRODUCTIONIZE_MAX_WIDTH)] : [PRODUCTIONIZE_DEFAULT_WIDTHS[0]]
  }
  return widths
}

/**
 * Normalizes requested formats to the supported raster allowlist.
 * Unknown values are ignored; an empty result falls back to the defaults.
 *
 * @param {unknown} rawFormats
 * @returns {string[]} unique formats in request order
 */
export function normalizeFormats(rawFormats) {
  const input = Array.isArray(rawFormats) ? rawFormats : PRODUCTIONIZE_DEFAULT_FORMATS
  const formats = []
  for (const raw of input) {
    let value = String(raw ?? '').trim().toLowerCase()
    if (value === 'jpg') value = 'jpeg'
    if (!PRODUCTIONIZE_FORMATS.includes(value)) continue
    if (!formats.includes(value)) formats.push(value)
  }
  return formats.length > 0 ? formats : [...PRODUCTIONIZE_DEFAULT_FORMATS]
}

/**
 * Clamps lossy quality into the supported 1..100 range.
 *
 * @param {unknown} value
 * @returns {number}
 */
export function normalizeQuality(value) {
  const parsed = Math.round(Number(value))
  if (!Number.isFinite(parsed)) return PRODUCTIONIZE_DEFAULT_QUALITY
  return Math.max(1, Math.min(100, parsed))
}

/** File extension for an output format (JPEG uses the conventional .jpg). */
export function formatExtension(format) {
  return FORMAT_EXTENSION[format] || 'png'
}

/** Media type for an output format. */
export function formatMediaType(format) {
  return FORMAT_MEDIA_TYPE[format] || 'image/png'
}

/** Safe, collision-free file name for one variant. */
export function variantFileName(stem, width, format) {
  return `${stem}-${Math.max(1, Math.floor(Number(width) || 1))}.${formatExtension(format)}`
}

/** Hex SHA-256 of a buffer (manifest integrity field). */
export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Derives a manifest-safe source label (basename only — never an absolute path).
 *
 * @param {string} ref original image reference
 * @returns {string}
 */
export function sourceLabel(ref) {
  const value = String(ref ?? '').trim()
  if (!value || value.startsWith('data:')) return 'inline-image'
  if (value.startsWith('sha256:')) return 'attachment-image'
  if (/^https?:\/\//i.test(value)) {
    try {
      return path.basename(new URL(value).pathname) || 'remote-image'
    } catch {
      return 'remote-image'
    }
  }
  return path.basename(value) || 'source-image'
}

/** Base name without extension (used when output_name is omitted). */
export function sourceStem(name) {
  const base = path.basename(String(name ?? '').trim() || 'production')
  const ext = path.extname(base)
  return ext ? base.slice(0, -ext.length) : base
}

/**
 * Sanitizes a user/model supplied stem through the project slugify implementation
 * and strips any path separators as defense in depth.
 *
 * @param {string} value
 * @param {(input: string) => string} [slugify]
 * @returns {string}
 */
export function safeStem(value, slugify) {
  const raw = String(value ?? '').trim() || 'production'
  let stem
  try {
    stem = typeof slugify === 'function' ? slugify(raw) : raw
  } catch {
    stem = raw
  }
  stem = String(stem ?? '')
    .replace(/[\\/]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return stem || 'production'
}

/**
 * Reads original/processed source metadata with Sharp so the tool never guesses
 * dimensions and fails honestly on undecodable input.
 *
 * @param {Buffer|Uint8Array} bytes
 * @param {string|undefined} mediaType
 * @param {string} ref
 * @returns {Promise<{name: string, mediaType: string, format: string, width: number, height: number, bytes: number, hash: string}>}
 */
export async function inspectProductionSource(bytes, mediaType, ref) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || [])
  const metadata = await sharp(buffer, { failOn: 'error' }).metadata()
  if (!metadata.width || !metadata.height) {
    throw new Error('Could not read source image dimensions: the input is not a decodable raster image')
  }
  const detectedFormat = String(metadata.format || '').toLowerCase()
  const hintedFormat = String(mediaType || '').replace('image/', '').toLowerCase().replace('jpg', 'jpeg')
  return {
    name: sourceLabel(ref),
    mediaType: mediaType || (detectedFormat ? `image/${detectedFormat}` : 'image/png'),
    format: detectedFormat || hintedFormat || 'png',
    width: metadata.width,
    height: metadata.height,
    bytes: buffer.length,
    hash: sha256Hex(buffer),
  }
}

/**
 * Encodes one responsive variant.
 * PNG/WebP preserve alpha; JPEG is flattened onto white because JPEG has no alpha channel.
 *
 * @param {Buffer|Uint8Array} sourceBytes
 * @param {{ width: number, format: string, quality: number }} options
 * @returns {Promise<{bytes: Buffer, width: number, height: number, format: string}>}
 */
export async function encodeProductionVariant(sourceBytes, { width, format, quality }) {
  let pipeline = sharp(sourceBytes, { failOn: 'error' }).resize({
    width: Math.max(1, Math.floor(Number(width) || 1)),
    withoutEnlargement: true,
  })

  if (format === 'jpeg') {
    pipeline = pipeline
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .jpeg({ quality, progressive: true })
  } else if (format === 'webp') {
    pipeline = pipeline.webp({ quality, effort: 4 })
  } else {
    pipeline = pipeline.png({ compressionLevel: 9, adaptiveFiltering: true })
  }

  const { data, info } = await pipeline.toBuffer({ resolveWithObject: true })
  return {
    bytes: data,
    width: info.width,
    height: info.height,
    format: info.format || format,
  }
}

/**
 * Assembles the manifest object. Every path-bearing field is a basename, so the
 * manifest cannot leak absolute paths outside the output directory.
 *
 * @param {{ source: object, settings: object, aiSteps: object[], variants: object[], createdAt?: string }} input
 * @returns {object}
 */
export function buildProductionManifest({ source, settings, aiSteps, variants, createdAt }) {
  return {
    generator: '@goodandready/dsh-image-gen',
    tool: 'productionize_image',
    manifestVersion: 1,
    createdAt: createdAt || new Date().toISOString(),
    source,
    settings,
    aiSteps,
    variants,
  }
}

/** Human-readable byte size for the dual-output summary. */
export function formatBytes(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}
