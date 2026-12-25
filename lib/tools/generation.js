import { buildPresentationMeta } from '../attachment-helper.js'
import { resolveInside } from '../security.js'
import { registerGenerationPackTool } from './generation-pack.js'
import { resolveOptimalProvider } from '../semantic-router.js'
import { defineTool } from '@deepseek-ai/dsh-tools'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import {
  IMAGE_SIZES,
  OUTPUT_FORMATS,
  PROVIDER_KEYS,
  makeProviders,
  normalizeCount,
  toLosslessJson,
  saveAttachmentSafe,
} from '../providers.js'
import { buildDualOutputMarkdown } from '../resolve-image.js'
import { executeWithQualityGate } from '../quality-gate.js'
import { buildAutopilotMarkdown, buildQualitySummary } from '../quality-autopilot.js'
import { resolveAssetOutputDir, buildSemanticSlug } from '../session-artifacts.js'
import { createApprovalGate } from '../approval-gate.js'
import { publishLiveProgress, abortLiveProgress } from '../live-progress.js'
import { calculateGenerationCost, assertBudgetAvailable, reserveSpend } from '../cost-meter.js'
import { trackAndAssertLoopGuard, trackProviderCall } from '../loop-guard.js'
import { getCachedGeneration, buildGenerationCacheKeyFromRequest } from '../generation-cache.js'
import { resolveFallbackChain, executeWithFallback, getProviderCooldown } from '../fallback-router.js'
import { loadAdaptiveHealthForProviders } from '../adaptive-router.js'
import {
  readHistory,
  findCachedGeneration,
  findCached,
  findCachedByPrompt,
  cachedResult,
} from '../history.js'
import {
  asyncPool,
  validateGenerationParams,
  prepareGenerationPrompt,
  saveGeneratedImageArtifact,
  resolveProviderModelFor,
  buildProviderConfig,
} from '../generation-helpers.js'

// generation — image-gen tools (generate_image, generate_image_pack). Extracted from apply() (#216).

export function registerGenerationTools(ctx, deps, options = {}) {
  const {
    config,
    live,
    resolveSource,
    slugify,
    resolveApiKey,
  } = deps
  ctx.effect(() => {
    ctx.tools.register(
    defineTool({
      name: 'generate_image',
      description: 'Generate an image from prompt. Saves the image to workspace and conversation. Pass count (1-4) for variations.',
      parameters: {
        prompt: {
          type: 'string',
          required: true,
          description: 'Detailed description of the image to generate.',
        },
        image_size: {
          type: 'string',
          description: `One of: ${IMAGE_SIZES.join(', ')}. Default: ${config?.defaultSize || 'square_hd'}.`,
        },
        aspect_ratio: {
          type: 'string',
          enum: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'],
          description: 'Optional aspect ratio (e.g. 16:9, 1:1), overrides image_size.',
        },
        seed: {
          type: 'integer',
          description: 'Optional seed for reproducible output.',
        },
        output_format: {
          type: 'string',
          enum: OUTPUT_FORMATS,
          description: `Output format. Default: ${config?.defaultFormat || 'png'}.`,
        },
        output_name: {
          type: 'string',
          description: 'Optional file name stem for the saved image.',
        },
        output_dir: {
          type: 'string',
          description: 'Optional custom directory to write images into.',
        },
        style_preset: {
          type: 'string',
          description: 'Optional aesthetic style preset (e.g. photorealistic, isometric_3d, pixel_art, claymation).',
        },
        steps: {
          type: 'integer',
          description: 'Optional denoising steps (1-150).',
        },
        sampler_name: {
          type: 'string',
          description: 'Optional sampling algorithm (e.g. euler, euler_ancestral, dpmpp_2m, dpmpp_sde, ddim).',
        },
        palette_colors: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional hex color codes (#1e1b4b) to harmonize palette.',
        },
        count: {
          type: 'integer',
          description: 'Variations count (1-4, default 1).',
        },
        prompts: {
          type: 'array',
          items: {
            oneOf: [
              { type: 'string' },
              { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } } },
            ],
          },
          description: 'Optional batch prompts (max 100; providerCallLimit applies per call).',
        },
        negative_prompt: {
          type: 'string',
          description: 'Optional text describing what NOT to draw.',
        },
        guidance_scale: {
          type: 'number',
          description: 'Optional prompt adherence (1-20).',
        },
        quality: {
          type: 'string',
          enum: ['auto', 'low', 'medium', 'high'],
          description: 'Optional quality for supported providers.',
        },
        style: {
          type: 'string',
          description: 'Optional style preset for supported providers.',
        },
        source_image: {
          type: 'string',
          description: 'Optional source image path or attachment ID for img2img.',
        },
        mask: {
          type: 'string',
          description: 'Optional inpaint mask path or attachment ID.',
        },
        strength: {
          type: 'number',
          description: 'Optional edit strength (0-1).',
        },
        quality_gate: {
          type: 'boolean',
          description: 'Optional automated quality gate override.',
        },
        quality_min_score: { type: 'number', description: 'Min quality score (0-1) for Autopilot retries.' },
        force: {
          type: 'boolean',
          description: 'Bypass cache and force new generation.',
        },
        reference_image: {
          type: 'string',
          description: 'Optional reference image path or URL for consistency.',
        },
        reference_strength: {
          type: 'number',
          description: 'Strength of reference influence (0.1-1.0).',
        },
        loras: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              path: { type: 'string', description: 'LoRA model path or URL' },
              scale: { type: 'number', description: 'Weight [0.1..2.0], default 1.0' },
            },
          },
          description: 'LoRA weights (FAL FLUX, ComfyUI #529).',
        },
        face_reference: {
          type: 'string',
          description: 'Portrait reference image for facial identity preservation.',
        },
        face_strength: {
          type: 'number',
          description: 'Facial identity similarity weight (0.1-1.0).',
        },
        model: {
          type: 'string',
          description: 'Optional model override, or "auto" to automatically select optimal model via semantic prompt routing (#462).',
        },
        provider: {
          type: 'string',
          description: 'Optional provider override, or "auto" to automatically route to optimal provider based on prompt intent (#462).',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            summary: { type: 'string' },
            channel: { type: 'string' },
            provider: { type: 'string' },
            model: { type: 'string' },
            _fallback: {
              type: 'object',
              additionalProperties: true,
              properties: {
                triggered: { type: 'boolean' },
                primaryProvider: { type: 'string' },
                providerUsed: { type: 'string' },
                attempts: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: true,
                    properties: {
                      provider: { type: 'string' },
                      durationMs: { type: 'number' },
                      success: { type: 'boolean' },
                      error: { type: 'string' },
                    },
                  },
                },
              },
            },
            path: { type: 'string' },
            url: { type: 'string' },
            width: { type: 'integer' },
            height: { type: 'integer' },
            seed: { type: 'integer' },
            prompt: { type: 'string' },
            originalPrompt: { type: 'string' },
            format: { type: 'string' },
            cost: { type: 'number' },
            fromCache: { type: 'boolean' },
            steps: { type: 'integer' },
            sampler_name: { type: 'string' },
            guidance_scale: { type: 'number' },
            negative_prompt: { type: 'string' },
            style_preset: { type: 'string' },
            reference_image: { type: 'string' },
            reference_strength: { type: 'number' },
            qualityReport: { type: 'object', additionalProperties: true },
            router: {
              type: 'object',
              additionalProperties: true,
              properties: {
                detected_intent: { type: 'string' },
                selected_provider: { type: 'string' },
                selected_model: { type: 'string' },
                reasoning: { type: 'string' },
                confidence: { type: 'number' },
                auto_routed: { type: 'boolean' },
              },
            },
            semanticRoute: {
              type: 'object',
              additionalProperties: true,
              properties: {
                intent: { type: 'string' },
                selected_provider: { type: 'string' },
                selected_model: { type: 'string' },
                reasoning: { type: 'string' },
                estimatedCostUSD: { type: 'number' },
              },
            },
            anchor: {
              type: 'object',
              additionalProperties: true,
              properties: {
                label: { type: 'string' },
                mode: { type: 'string' },
              },
            },
            attachment: {
              type: 'object',
              additionalProperties: true,
              properties: {
                attachmentId: { type: 'string' },
                mediaType: { type: 'string' },
                bytes: { type: 'integer' },
                width: { type: 'integer' },
                height: { type: 'integer' },
                name: { type: 'string' },
              },
            },
            images: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  path: { type: 'string' },
                  url: { type: 'string' },
                  width: { type: 'integer' },
                  height: { type: 'integer' },
                  seed: { type: 'integer' },
                  prompt: { type: 'string' },
                  originalPrompt: { type: 'string' },
                  format: { type: 'string' },
                  cost: { type: 'number' },
                  fromCache: { type: 'boolean' },
                  steps: { type: 'integer' },
                  sampler_name: { type: 'string' },
                  guidance_scale: { type: 'number' },
                  negative_prompt: { type: 'string' },
                  style_preset: { type: 'string' },
                  reference_image: { type: 'string' },
                  reference_strength: { type: 'number' },
                  qualityReport: { type: 'object', additionalProperties: true },
                  _fallback: {
                    type: 'object',
                    additionalProperties: true,
                    properties: {
                      triggered: { type: 'boolean' },
                      primaryProvider: { type: 'string' },
                      providerUsed: { type: 'string' },
                      attempts: {
                        type: 'array',
                        items: {
                          type: 'object',
                          additionalProperties: true,
                          properties: {
                            provider: { type: 'string' },
                            durationMs: { type: 'number' },
                            success: { type: 'boolean' },
                            error: { type: 'string' },
                          },
                        },
                      },
                    },
                  },
                  provider: { type: 'string' },
                  model: { type: 'string' },
                  attachment: {
                    type: 'object',
                    additionalProperties: true,
                    properties: {
                      attachmentId: { type: 'string' },
                      mediaType: { type: 'string' },
                      bytes: { type: 'integer' },
                      width: { type: 'integer' },
                      height: { type: 'integer' },
                      name: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      render(args, value) {
          const list = value.images || [value]
          const lines = list.map((img) => `Generated image (${img.width}×${img.height}, ${img.format}, seed ${img.seed}) via ${value.provider || 'image-gen'}/${value.model || 'default'}: ${img.path}`)
          if (value.router?.auto_routed) {
            lines.push(`> 🧭 **Smart Router**: Auto-routed to \`${value.router.selected_provider}/${value.router.selected_model}\` (intent: *${value.router.detected_intent}*, confidence: ${(value.router.confidence * 100).toFixed(0)}%). ${value.router.reasoning}`)
          }
          const summary = lines.join('\n')
          if (live().deliverAs !== 'image') {
            const urls = list.map((img) => img.url).filter(Boolean)
            const mdLinks = list.map((img) => `![Generated Image](${img.url})`).join('\n')
            return [{ type: 'text', text: urls.length ? `${summary}\n${mdLinks}` : summary }]
          }
          const blocks = [{ type: 'text', text: summary }]
          for (const img of list) if (img.attachment) blocks.push({ type: 'image', attachment: img.attachment })
          return blocks
        },
        presentationMeta(args, value) {
          return buildPresentationMeta(value)
        },
      },
      isConcurrencySafe: () => false,
      timeoutMs: (config?.timeoutMs || 180000) + 30000,
      async execute(args, exec) {
        const cfg = live()

        // #168: Fail-fast loop guard protecting against runaway agent loops
        const sessionId = exec?.agent?.session?.id || exec?.agent?.session?.header?.id || 'session'
        if (cfg.loopGuardLimit > 0) {
          trackAndAssertLoopGuard(sessionId, {
            limit: cfg.loopGuardLimit,
            prompt: args.prompt,
            exec,
          })
        }

        let { provider, deliverAs, size, aspectPixels, format } = validateGenerationParams(cfg, args)

        let semanticRoute = null
        if (provider === 'auto' || args.model === 'auto' || cfg.autoRouting === true) {
          const adaptiveHealth = await loadAdaptiveHealthForProviders(PROVIDER_KEYS, getProviderCooldown)
          semanticRoute = resolveOptimalProvider({ prompt: args.prompt, cfg, availableProviders: PROVIDER_KEYS, health: adaptiveHealth })
          if (provider === 'auto') {
            provider = semanticRoute.selected_provider
          }
        }
        const resolveModel = (providerKey) => resolveProviderModelFor(providerKey, {
          cfg,
          args,
          semanticRoute,
          selectedProvider: provider,
        })
        const effectiveModel = resolveModel(provider)
        // #610/#647: cache/cost identity follows the model actually dispatched.
        const cacheModel = effectiveModel

        // Subscriptions service is optional: without it, subscription providers
        // gracefully decline while other providers continue functioning.
        let subscriptionImages
        try { subscriptionImages = ctx.get && ctx.get('subscriptionImages') } catch (_err) { subscriptionImages = undefined }

        const sourceInput = args.source_image || args.image
        const source = sourceInput ? await resolveSource(ctx, exec, sourceInput) : undefined

        const maskInput = args.mask || args.mask_image
        const mask = maskInput ? await resolveSource(ctx, exec, maskInput) : undefined

        const {
          enhanced,
          effectivePrompt,
          effectiveNegative,
          effectiveGuidance,
          activeAnchor,
          resolvedFaceRef,
          resolvedRefImage,
        } = await prepareGenerationPrompt({ ctx, cfg, args, exec, sessionId, provider, resolveSource })

        // #167: Assert daily budget availability before calling API
        const totalCount = Array.isArray(args.prompts) && args.prompts.length ? args.prompts.length : normalizeCount(args.count)
        const estimatedCost = calculateGenerationCost({
          provider,
          model: effectiveModel,
          size,
          count: totalCount,
        })

        const callId = exec?.callId || ('gen_' + Math.random().toString(36).slice(2, 8))

        // #450: Interactive Generation Approval Gate before billable API execution
        if (cfg.requireApproval === true) {
          const plan = {
            callId,
            prompt: effectivePrompt,
            originalPrompt: args.prompt,
            provider,
            model: effectiveModel,
            size,
            aspectRatio: args.aspect_ratio || 'default',
            count: totalCount,
            estimatedCost,
            timeoutSec: cfg.approvalTimeoutSec || 120,
          }

          if (exec?.interactive === false) {
            throw new Error(`Interactive approval required: generation plan estimated at $${estimatedCost.toFixed(4)} USD (${provider}/${effectiveModel}). User confirmation required via /dsh-image-gen/approval.`)
          }

          publishLiveProgress(callId, {
            stage: 'waiting_approval',
            approval: plan,
          })

          const gate = createApprovalGate({
            callId,
            plan,
            timeoutSec: cfg.approvalTimeoutSec || 120,
            signal: exec?.signal,
          })

          try {
            await gate.wait()
            publishLiveProgress(callId, {
              stage: 'Generating...',
            })
          } catch (err) {
            abortLiveProgress(callId, err.message)
            throw err
          }
        }

        assertBudgetAvailable(estimatedCost, cfg.dailyBudgetUsd)
        const providerDepsBase = {
          fetchImpl: (deps && typeof deps.fetchImpl === 'function' ? deps.fetchImpl : fetch),
          resolveKey: (ref) => resolveApiKey(ctx, ref),
          subscriptionImages,
        }
        const jobBase = {
          prompt: effectivePrompt,
          size,
          format,
          seed: args.seed,
          steps: args.steps,
          samplerName: args.sampler_name,
          signal: exec?.signal,
          negativePrompt: effectiveNegative,
          guidanceScale: effectiveGuidance,
          source,
          mask,
          strength: args.strength,
          quality: args.quality,
          style: args.style,
          aspectPixels,
          aspectRatio: args.aspect_ratio,
          faceReference: resolvedFaceRef,
          faceStrength: args.face_strength || activeAnchor?.strength,
          referenceImage: resolvedRefImage,
          referenceStrength: args.reference_strength || activeAnchor?.strength,
          loras: args.loras,
          watermark: args.watermark || cfg.watermark || 'default',
          onProgress: exec?.onProgress,
          callId,
        }
        const providerModels = Object.fromEntries(PROVIDER_KEYS.map((k) => [k, resolveModel(k)]))
        const providerGenerators = Object.fromEntries(PROVIDER_KEYS.map((k) => {
          const cfgForProvider = buildProviderConfig(cfg, k, providerModels[k])
          const depsForProvider = { ...providerDepsBase, cfg: cfgForProvider }
          const jobForProvider = { ...jobBase, model: providerModels[k] }
          return [k, makeProviders(depsForProvider, jobForProvider)[k]]
        }))
        // Subscription providers return {ok:false, reason} instead of throwing:
        // rejection reaches the model as text. Without this guard,
        // execution would proceed with empty bytes.
        const guard = (generated) => { if (generated && generated.ok === false) throw new Error(generated.reason) }

        const seedBase = args.seed ?? Math.floor(Math.random() * 100000)
        // Fallback cascade: evaluate configured provider, falling back to alternates
        // (fal -> custom -> codex -> grok), accumulating failure diagnostics.
        const order = resolveFallbackChain(provider, cfg.fallbackProviders, PROVIDER_KEYS)
        const qgEnabled = args.quality_gate ?? cfg.qualityGate
        const generators = Object.fromEntries(PROVIDER_KEYS.map((k) => [
          k,
          async (s, p) => {
            const providerModel = providerModels[k]
            const requestCacheHash = buildGenerationCacheKeyFromRequest({ args, cfg, provider, model: cacheModel, prompt: p, seed: s, source, mask, resolvedFaceRef, resolvedRefImage, guidanceScale: effectiveGuidance })
            let totalAttempts = 0
            let accumulatedCost = 0
            let totalLatencyMs = 0
            const providerEstimatedCost = calculateGenerationCost({
              provider: k,
              model: providerModel,
              size,
              count: totalCount,
            })
            // #353, #355: Pipeline reserves budget per attempt, evaluates raw gen.bytes, and commits spend per attempt
            const perAttemptCost = Math.max(0, (Number(providerEstimatedCost) || 0) / Math.max(1, totalCount)) // #687: zero-cost providers stay free
            const rawGenerate = async (seedVal, attemptCtx = {}) => {
              // #648: every paid provider invocation counts against the per-turn limit.
              trackProviderCall(sessionId, {
                limit: cfg.providerCallLimit,
                exec,
                label: `generate_image provider call (${k})`,
              })
              const reservation = reserveSpend(perAttemptCost, cfg.dailyBudgetUsd)
              const startedAt = Date.now()
              totalAttempts++
              let committed = false
              try {
                const attemptPrompt = attemptCtx?.promptSuffix ? `${p}${attemptCtx.promptSuffix}` : p
                const gen = await providerGenerators[k](seedVal, attemptPrompt)
                guard(gen)
                const attemptCost = Number(gen.cost) || perAttemptCost
                accumulatedCost += attemptCost
                reservation.commit(attemptCost, {
                  ctx,
                  meta: { provider: k, model: providerModel, prompt: p, seed: seedVal },
                })
                committed = true
                return gen
              } finally {
                totalLatencyMs += Date.now() - startedAt
                if (!committed) {
                  reservation.release()
                }
              }
            }

            const { generated: acceptedGen, qualityReport } = await executeWithQualityGate(
              rawGenerate,
              {
                initialSeed: s,
                enabled: qgEnabled,
                ctx,
                prompt: p,
                minScore: args.quality_min_score,
              }
            )

            // Save the accepted artifact ONCE (spend already committed per attempt)
            const saved = await saveGeneratedImageArtifact({
              ctx,
              exec,
              cfg,
              args,
              gen: acceptedGen,
              model: providerModel,
              promptArg: p,
              jobSeed: qualityReport.seedUsed ?? s,
              provider: k,
              deliverAs,
              size,
              format,
              effectiveNegative,
              effectiveGuidance,
              enhanced,
              slugify,
              estimatedCost: accumulatedCost || providerEstimatedCost,
              totalCount,
              recordSpend: false,
              source,
              mask,
              resolvedFaceRef,
              resolvedRefImage,
              latencyMs: totalLatencyMs,
              qualitySummary: buildQualitySummary(qualityReport, totalAttempts), cacheHash: requestCacheHash,
            })

            return {
              ...saved,
              provider: k,
              model: providerModel,
              qualityReport: {
                ...qualityReport,
                attempts: totalAttempts,
                totalCost: accumulatedCost,
              },
            }
          }
        ]))
        const images = []
        const historyEntries = (cfg.cacheBySeed || cfg.cacheByPrompt) ? await readHistory() : []
        const checkCache = async (seedVal, promptVal) => {
          // #357: force disables ALL caches (both disk cache and history cache)
          if (args.force) return undefined

          // #609: the read key goes through the same builder as the write path.
          const h = buildGenerationCacheKeyFromRequest({
            args,
            cfg,
            provider,
            model: cacheModel,
            prompt: promptVal,
            seed: seedVal,
            source,
            mask,
            resolvedFaceRef,
            resolvedRefImage,
            guidanceScale: effectiveGuidance,
          })

          // #170: Content-addressed disk cache check (<50ms return)
          if (cfg.diskCache !== false) {
            const diskHit = getCachedGeneration(h, { force: args.force })
            if (diskHit) {
              const extension = diskHit.mediaType === 'image/jpeg' ? 'jpg' : diskHit.mediaType === 'image/webp' ? 'webp' : 'png'
              const baseSlug = args.output_name
                ? slugify(args.output_name)
                : buildSemanticSlug(promptVal, 'image')
              const stem = `${baseSlug}-${Date.now().toString(36)}-${seedVal}`
              const name = `${stem}.${extension}`
              const { attachment, localUrl } = await saveAttachmentSafe(ctx, { bytes: diskHit.bytes, mediaType: diskHit.mediaType, name })
              const sessionCwd = exec?.agent?.session?.header?.cwd
              const outDir = resolveAssetOutputDir({
                cwd: process.cwd(),
                sessionCwd,
                session: exec?.agent?.session,
                cfg,
                args,
              })
              await mkdir(outDir, { recursive: true })
              const filePath = path.join(outDir, name)
              await writeFile(filePath, diskHit.bytes)

              return {
                path: filePath,
                url: localUrl,
                width: diskHit.width || attachment.width,
                height: diskHit.height || attachment.height,
                seed: seedVal,
                prompt: promptVal,
                cost: 0,
                fromCache: true,
                format: diskHit.mediaType.replace('image/', ''),
                attachment: {
                  attachmentId: attachment.attachmentId,
                  mediaType: attachment.mediaType,
                  bytes: attachment.bytes,
                  width: attachment.width,
                  height: attachment.height,
                  name: attachment.name,
                },
              }
            }
          }

          if (!cfg.cacheBySeed && !cfg.cacheByPrompt) return undefined
          const hPrompt = h
          const found = findCachedGeneration(historyEntries, hPrompt)
          if (found) return await cachedResult(found)
          const srcHash = (source && source.bytes) ? createHash('sha256').update(source.bytes).digest('hex') : undefined
          const mskHash = (mask && mask.bytes) ? createHash('sha256').update(mask.bytes).digest('hex') : undefined
          const rfHash = (resolvedRefImage && resolvedRefImage.bytes)
            ? createHash('sha256').update(resolvedRefImage.bytes).digest('hex')
            : ((resolvedFaceRef && resolvedFaceRef.bytes) ? createHash('sha256').update(resolvedFaceRef.bytes).digest('hex') : undefined)

          const requestedCriteria = {
            provider,
            model: cacheModel,
            cacheHash: h,
            format: args.output_format || cfg.defaultFormat || 'png',
            aspectRatio: args.aspect_ratio || cfg.defaultAspectRatio,
            size: args.aspect_ratio ? 'custom' : (args.image_size || cfg.defaultSize),
            quality: args.quality,
            style: args.style,
            strength: args.strength,
            sourceHash: srcHash,
            maskHash: mskHash,
            refHash: rfHash,
          }
          if (cfg.cacheBySeed) {
            const bySeed = await findCached(historyEntries, seedVal, promptVal, requestedCriteria)
            if (bySeed) return await cachedResult(bySeed)
          }
          if (cfg.cacheByPrompt) {
            const byPrompt = await findCachedByPrompt(historyEntries, promptVal, requestedCriteria)
            if (byPrompt) return await cachedResult(byPrompt)
          }
          return undefined
        }

        const batchPrompts = Array.isArray(args.prompts) && args.prompts.length ? args.prompts : null
        if (batchPrompts) {
          if (batchPrompts.length > 100) {
            throw new Error(`Too many prompts in one batch (${batchPrompts.length}); maximum is 100.`)
          }
          const tasks = batchPrompts.map((item, i) => async () => {
            const text = typeof item === 'string' ? item : (item && item.text) || ''
            const cached = await checkCache(seedBase + i, text)
            return cached || await executeWithFallback(generators, order, seedBase + i, text, { logger: ctx.logger, models: providerModels })
          })
          const parallelResults = await asyncPool(tasks, 3)
          images.push(...parallelResults)
        } else {
          const count = normalizeCount(args.count)
          const tasks = Array.from({ length: count }, (_, i) => async () => {
            const cached = await checkCache(seedBase + i, effectivePrompt)
            return cached || await executeWithFallback(generators, order, seedBase + i, effectivePrompt, { logger: ctx.logger, models: providerModels })
          })
          const parallelResults = await asyncPool(tasks, 3)
          images.push(...parallelResults)
        }
        const first = images[0]
        const actualProvider = first.provider || provider
        const actualModel = first.model || effectiveModel
        let dualOutputSummary = buildDualOutputMarkdown({
          action: 'generated',
          filePath: first.path,
          width: first.width,
          height: first.height,
          mediaType: first.mediaType || ('image/' + (first.format || 'png')),
          seed: first.seed,
          provider: actualProvider,
          model: actualModel,
          cost: first.cost,
          attachmentId: first.attachment?.attachmentId || 'N/A',
        })
        if (first.qualityReport?.exhausted) {
          dualOutputSummary += `\n\n> ⚠️ **Quality Gate Warning**: Visual quality checks failed after ${first.qualityReport.attempts || 3} attempts (${first.qualityReport.defect || 'defect detected'}). Image retained with potential defects.`
        } else {
          dualOutputSummary += buildAutopilotMarkdown(first.qualityReport)
        }
        if (semanticRoute) {
          const costText = Number.isFinite(semanticRoute.estimatedCostUSD)
            ? ` (est. $${semanticRoute.estimatedCostUSD})`
            : ''
          const reason = String(semanticRoute.reasoning || '').trim()
          const shortReason = reason.length > 180 ? `${reason.slice(0, 177)}...` : reason
          dualOutputSummary += `\n\n> 🧭 Semantic route: **${semanticRoute.detected_intent}** -> ${semanticRoute.selected_provider}/${semanticRoute.selected_model}${costText}.${shortReason ? ` ${shortReason}` : ''}`
        }
        const semanticRouteResult = semanticRoute
          ? {
              intent: semanticRoute.detected_intent,
              selected_provider: semanticRoute.selected_provider,
              selected_model: semanticRoute.selected_model,
              reasoning: semanticRoute.reasoning,
              estimatedCostUSD: semanticRoute.estimatedCostUSD,
              ...(semanticRoute.adaptive ? { adaptive: semanticRoute.adaptive } : {}),
            }
          : undefined
        return toLosslessJson({ summary: dualOutputSummary, channel: actualProvider, provider: actualProvider, model: actualModel, router: semanticRoute, semanticRoute: semanticRouteResult, _fallback: first._fallback, anchor: activeAnchor ? { label: activeAnchor.label, mode: activeAnchor.mode } : undefined, ...first, images })
      },
    }),
  )
  }, 'dsh-image-gen: tool generate_image')
  if (!options.coreOnly) {
    registerGenerationPackTool(ctx, deps)
  }
}
