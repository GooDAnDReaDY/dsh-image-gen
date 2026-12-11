// lib/tools/productionize.js — productionize_image tool (#637).
// Extracted from processing-advanced.js to keep every module within the
// 800-line standard; still registered through the processing group.

import { defineTool } from '@deepseek-ai/dsh-tools'
import path from 'node:path'
import { mkdir } from 'node:fs/promises'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import {
  toLosslessJson,
  saveAttachmentSafe,
  upscaleImageFal,
  removeBackgroundFal,
} from '../providers.js'
import { sanitizeErrorAndLogs, resolveInside } from '../security.js'
import { renderToolOutput } from '../attachment-helper.js'
import { trackAndAssertLoopGuard, trackProviderCall } from '../loop-guard.js'
import { reserveSpend } from '../cost-meter.js'
import {
  parseAiUpscale,
  normalizeWidths,
  normalizeFormats,
  normalizeQuality,
  formatMediaType,
  variantFileName,
  sha256Hex,
  safeStem,
  sourceStem,
  inspectProductionSource,
  encodeProductionVariant,
  buildProductionManifest,
  formatBytes,
} from '../productionize-helpers.js'

/** Estimated FAL charges for the explicit AI steps in productionize_image (#637). */
const PRODUCTIONIZE_AI_UPSCALE_COST_USD = 0.025
const PRODUCTIONIZE_REMOVE_BACKGROUND_COST_USD = 0.02

export function registerProductionizeTools(ctx, deps) {
  const { live, resolveSource, slugify, resolveApiKey } = deps
  // #637: productionize_image — responsive asset pack with explicit AI steps.
  ctx.effect(() => {
    ctx.tools.register(
      defineTool({
        name: 'productionize_image',
        description:
          'Productionize a source image into a responsive asset pack: resize to a width ladder, '
          + 'convert to PNG/WebP/JPEG with alpha-safe handling, optionally run explicitly requested '
          + 'paid AI upscaling (FAL clarity) and background removal (FAL BiRefNet), then write every '
          + 'variant atomically with a SHA-256 manifest. Returns a summary, file list, manifest and inline preview.',
        parameters: {
          image: {
            type: 'string',
            required: true,
            description: 'Source image: workspace path, attachment id (sha256:...), data URI, or http(s) URL.',
          },
          widths: {
            type: 'array',
            items: { type: 'number' },
            description: 'Responsive width ladder in px (default: [320, 640, 1024, 1920]). Widths above the source are skipped unless an AI upscale step ran first.',
          },
          formats: {
            type: 'array',
            items: { type: 'string', enum: ['png', 'webp', 'jpeg'] },
            description: 'Output formats (default: ["png", "webp"]). PNG/WebP preserve alpha; JPEG is flattened onto white.',
          },
          quality: {
            type: 'number',
            description: 'Lossy quality 1-100 for WebP/JPEG (default: 82). Ignored for PNG.',
          },
          output_dir: {
            type: 'string',
            description: 'Output directory relative to the workspace root (default: configured outputDir or "generated/images").',
          },
          output_name: {
            type: 'string',
            description: 'Optional file name stem. Slugs are sanitized; files are named <stem>-<width>.<ext>.',
          },
          remove_background: {
            type: 'boolean',
            description: 'Explicitly remove the background with FAL BiRefNet before resizing (paid call; requires a FAL API key). Defaults to false.',
          },
          ai_upscale: {
            oneOf: [
              { type: 'boolean' },
              { type: 'number', enum: [2, 4] },
              { type: 'string', enum: ['false', 'true', '2', '4'] },
            ],
            description: 'Explicitly AI-upscale with FAL clarity before resizing: false/true (2x)/2/4. Requires a FAL API key. Defaults to false.',
          },
        },
        output: {
        render: (_args, value) => renderToolOutput(value),
        schema: {
            type: 'object',
            additionalProperties: true,
            properties: {
              summary: { type: 'string' },
              path: { type: 'string' },
              url: { type: 'string' },
              manifestPath: { type: 'string' },
              outputDir: { type: 'string' },
              source: { type: 'object', additionalProperties: true },
              settings: { type: 'object', additionalProperties: true },
              files: { type: 'array', items: { type: 'object', additionalProperties: true } },
              aiSteps: { type: 'array', items: { type: 'object', additionalProperties: true } },
              totalCostUsd: { type: 'number' },
              width: { type: 'number' },
              height: { type: 'number' },
              format: { type: 'string' },
              preview: { type: 'object', additionalProperties: true },
              attachment: { type: 'object', additionalProperties: true },
            },
          },
        },
        async execute(args, exec) {
          try {
            const cfg = live()
            if (cfg.enabled === false) {
              throw new Error('Image generation is disabled in settings (dsh-image-gen.enabled is false); enable it in Settings → Image generation.')
            }

            const sessionId = exec?.agent?.session?.id || exec?.agent?.session?.header?.id || 'session'
            trackAndAssertLoopGuard(sessionId, { limit: cfg.loopGuardLimit, prompt: 'productionize_image', exec })

            const source = await resolveSource(ctx, exec, args.image)
            if (!source || !source.bytes || source.bytes.length === 0) {
              throw new Error('Source image not found or empty: ' + String(args.image || ''))
            }
            if (source.mediaType === 'image/svg+xml') {
              throw new Error('productionize_image requires a raster source (PNG, JPEG, WebP or GIF); SVG is not supported.')
            }

            // Decode and hash the original before any AI step so the manifest
            // always describes the true input, not the processed bitmap.
            const originalSource = await inspectProductionSource(source.bytes, source.mediaType, args.image)
            const aiFactor = parseAiUpscale(args.ai_upscale)
            const removeBackground = args.remove_background === true || args.remove_background === 'true'
            const wantsAi = aiFactor > 0 || removeBackground
            const apiKeyRef = cfg.apiKeyEnv || 'FAL_API_KEY'

            let falKey = ''
            if (wantsAi) {
              falKey = typeof resolveApiKey === 'function' ? await resolveApiKey(ctx, apiKeyRef) : ''
              if (!falKey) {
                const requestedSteps = [
                  aiFactor > 0 ? `ai_upscale (${aiFactor}x)` : '',
                  removeBackground ? 'remove_background' : '',
                ].filter(Boolean).join(' + ')
                throw new Error(
                  `${requestedSteps} requires a FAL API key. Configure "${apiKeyRef}" `
                  + '(Settings → Image generation → apiKeyEnv) or call productionize_image again without AI steps. '
                  + 'No provider call was made.',
                )
              }
            }

            const sessionCwd = exec?.agent?.session?.header?.cwd
            const outDir = resolveInside(sessionCwd || process.cwd(), args.output_dir || cfg.outputDir || 'generated/images')

            const fetcher = (deps && typeof deps.fetchImpl === 'function') ? deps.fetchImpl : fetch
            const falDeps = { fetchImpl: fetcher, resolveKey: async () => falKey, cfg }

            let workingBytes = Buffer.isBuffer(source.bytes) ? source.bytes : Buffer.from(source.bytes)
            let workingMediaType = source.mediaType || 'image/png'
            const aiSteps = []
            let totalCostUsd = 0

            if (aiFactor > 0) {
              trackProviderCall(sessionId, {
                limit: cfg.providerCallLimit,
                exec,
                label: 'productionize_image ai_upscale (fal-ai/clarity-upscaler)',
              })
              const reservation = reserveSpend(PRODUCTIONIZE_AI_UPSCALE_COST_USD, cfg.dailyBudgetUsd)
              let upscaled
              try {
                upscaled = await upscaleImageFal(falDeps, {
                  imageBytes: workingBytes,
                  mediaType: workingMediaType,
                  scale: aiFactor,
                  signal: exec?.signal,
                })
                if (!upscaled || !upscaled.bytes || upscaled.bytes.length === 0) {
                  throw new Error('ai_upscale provider returned empty or invalid image data')
                }
              } catch (err) {
                reservation.release()
                throw err
              }
              reservation.commit(PRODUCTIONIZE_AI_UPSCALE_COST_USD, {
                ctx,
                meta: { tool: 'productionize_image', step: 'ai_upscale', model: 'fal-ai/clarity-upscaler', factor: aiFactor },
              })
              workingBytes = upscaled.bytes
              workingMediaType = upscaled.mediaType || 'image/png'
              totalCostUsd += PRODUCTIONIZE_AI_UPSCALE_COST_USD
              aiSteps.push({
                step: 'ai_upscale',
                provider: 'fal',
                model: 'fal-ai/clarity-upscaler',
                factor: aiFactor,
                cost: PRODUCTIONIZE_AI_UPSCALE_COST_USD,
              })
            }

            if (removeBackground) {
              trackProviderCall(sessionId, {
                limit: cfg.providerCallLimit,
                exec,
                label: 'productionize_image remove_background (fal-ai/birefnet)',
              })
              const reservation = reserveSpend(PRODUCTIONIZE_REMOVE_BACKGROUND_COST_USD, cfg.dailyBudgetUsd)
              let cutout
              try {
                cutout = await removeBackgroundFal(falDeps, {
                  imageBytes: workingBytes,
                  mediaType: workingMediaType,
                  signal: exec?.signal,
                })
                if (!cutout || !cutout.bytes || cutout.bytes.length === 0) {
                  throw new Error('remove_background provider returned empty or invalid image data')
                }
              } catch (err) {
                reservation.release()
                throw err
              }
              reservation.commit(PRODUCTIONIZE_REMOVE_BACKGROUND_COST_USD, {
                ctx,
                meta: { tool: 'productionize_image', step: 'remove_background', model: 'fal-ai/birefnet' },
              })
              workingBytes = cutout.bytes
              workingMediaType = cutout.mediaType || 'image/png'
              totalCostUsd += PRODUCTIONIZE_REMOVE_BACKGROUND_COST_USD
              aiSteps.push({
                step: 'remove_background',
                provider: 'fal',
                model: 'fal-ai/birefnet',
                cost: PRODUCTIONIZE_REMOVE_BACKGROUND_COST_USD,
              })
            }

            // Re-derive the effective bitmap size after AI steps: the width
            // ladder must never silently upscale with Sharp alone.
            const effectiveSource = await inspectProductionSource(workingBytes, workingMediaType, args.image)
            const widths = normalizeWidths(args.widths, effectiveSource.width)
            const formats = normalizeFormats(args.formats)
            const quality = normalizeQuality(args.quality)
            const stem = safeStem(args.output_name || sourceStem(originalSource.name), slugify)
            const settings = {
              widths,
              formats,
              quality,
              removeBackground,
              aiUpscale: aiFactor > 0 ? aiFactor : false,
            }

            const builtVariants = []
            for (const width of widths) {
              for (const format of formats) {
                const encoded = await encodeProductionVariant(workingBytes, { width, format, quality })
                const file = variantFileName(stem, encoded.width, format)
                const filePath = path.join(outDir, file)
                await writeFileAtomic(filePath, encoded.bytes, { mode: 0o600, dirMode: 0o700 })
                builtVariants.push({
                  path: filePath,
                  file,
                  width: encoded.width,
                  height: encoded.height,
                  format,
                  bytes: encoded.bytes.length,
                  hash: sha256Hex(encoded.bytes),
                  buffer: encoded.bytes,
                })
              }
            }
            if (builtVariants.length === 0) {
              throw new Error('productionize_image produced no variants; check widths/formats and the source image')
            }

            const manifest = buildProductionManifest({
              source: originalSource,
              settings,
              aiSteps,
              variants: builtVariants.map(({ path: _path, buffer: _buffer, ...variant }) => variant),
            })
            const manifestPath = path.join(outDir, `${stem}-manifest.json`)
            await writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600, dirMode: 0o700 })

            const primaryFormat = formats[0]
            const maxWidth = Math.max(...builtVariants.map((variant) => variant.width))
            const primary = builtVariants.find((variant) => variant.width === maxWidth && variant.format === primaryFormat)
              || builtVariants.find((variant) => variant.width === maxWidth)
              || builtVariants[0]

            const { attachment, localUrl } = await saveAttachmentSafe(ctx, {
              bytes: primary.buffer,
              mediaType: formatMediaType(primary.format),
              name: primary.file,
            })
            const previewUrl = localUrl || primary.path
            const files = builtVariants.map(({ path: filePath, buffer: _buffer, ...variant }) => ({ ...variant, path: filePath }))

            const summaryLines = [
              `### Production Asset Pack: ${stem}`,
              `- **Source**: ${originalSource.name} — ${originalSource.width}×${originalSource.height} ${String(originalSource.format).toUpperCase()} (${formatBytes(originalSource.bytes)})`,
              `- **Variants**: ${files.length} files in \`${outDir}\``,
              `- **Widths**: ${widths.join(', ')} px • **Formats**: ${formats.join(', ')}${formats.some((format) => format !== 'png') ? ` • quality ${quality}` : ''}`,
            ]
            if (aiSteps.length > 0) {
              const costText = totalCostUsd > 0 ? ` • est. $${totalCostUsd.toFixed(3)}` : ''
              summaryLines.push(`- **AI steps**: ${aiSteps.map((step) => `${step.step} (${step.model})`).join(', ')}${costText}`)
            }
            summaryLines.push(`- **Manifest**: \`${manifestPath}\``)
            summaryLines.push('')
            summaryLines.push('**Files**')
            for (const file of files) {
              summaryLines.push(`- \`${file.file}\` — ${file.width}×${file.height} ${file.format.toUpperCase()}, ${formatBytes(file.bytes)}, sha256:${file.hash.slice(0, 12)}…`)
            }
            summaryLines.push('')
            summaryLines.push(`![Production preview](${previewUrl})`)

            return toLosslessJson({
              summary: summaryLines.join('\n'),
              path: primary.path,
              url: previewUrl,
              manifestPath,
              outputDir: outDir,
              source: originalSource,
              settings,
              files,
              aiSteps,
              totalCostUsd,
              width: primary.width,
              height: primary.height,
              format: primary.format,
              attachment,
              preview: {
                path: primary.path,
                url: previewUrl,
                width: primary.width,
                height: primary.height,
                format: primary.format,
              },
            })
          } catch (err) {
            throw new Error(sanitizeErrorAndLogs(err.message || err))
          }
        },
      }),
    )
  }, 'dsh-image-gen: tool productionize_image')
}
