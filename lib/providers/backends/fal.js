import {
  falAuthHeader,
  normalizeMediaType,
  submitJob,
  pollStatus,
  isHttpReferenceUrl,
  downloadProviderImage,
  fetchWithTimeout,
  resolveFetchTimeouts,
} from '../shared-helpers.js'

/**
 * @param {fetchImpl: Function, resolveKey: Function, cfg: object} deps
 * @param {prompt?: string, size?: string, format?: string, seed?: number, signal?: AbortSignal,
 *   negativePrompt?: string, guidanceScale?: number, source?: object, mask?: object, strength?: number,
 *   quality?: string, style?: string, aspectPixels?: number[], aspectRatio?: string, onProgress?: Function, callId?: string} job
 */
export function createFalGenerator(deps, job) {
  const { fetchImpl, resolveKey, cfg } = deps
  const { prompt, size, format, seed, signal, negativePrompt, guidanceScale, steps, samplerName, source, mask, strength, quality, style, aspectPixels, aspectRatio, onProgress } = job

  async function fal(seedArg = seed, promptArg = prompt) {
    const key = await resolveKey(cfg.apiKeyEnv)
    const isEdit = Boolean(source && source.bytes)
    const hasRef = Boolean(job.referenceImage && (job.referenceImage.bytes || isHttpReferenceUrl(job.referenceImage.url)))
    const requestedModel = typeof job.model === 'string' && job.model.trim() ? job.model.trim() : undefined
    const baseModel = requestedModel || cfg.model || 'fal-ai/flux/dev'
    const editModelFromBase = /kontext|image-to-image|inpaint|redux/i.test(baseModel)
      ? baseModel
      : 'fal-ai/flux/dev/image-to-image'
    const targetModel = isEdit
      ? (mask && mask.bytes ? 'fal-ai/flux-pro/v1/inpaint' : editModelFromBase)
      : (hasRef && (baseModel === 'fal-ai/flux/dev' || baseModel === 'fal-ai/flux-schnell' || baseModel === 'fal-ai/flux-pro')
          ? 'fal-ai/flux/dev/redux'
          : baseModel)
    // FAL rejects image_size: "custom". Map aspect_ratio to a named size.
    const aspectToSize = {
      '1:1': 'square_hd',
      '16:9': 'landscape_16_9',
      '9:16': 'portrait_16_9',
      '4:3': 'landscape_4_3',
      '3:4': 'portrait_4_3',
      '3:2': 'landscape_4_3',
      '2:3': 'portrait_4_3',
    }
    const falSize = (size === 'custom' && aspectRatio) ? (aspectToSize[aspectRatio] || 'square_hd') : size
    // #631: FLUX Kontext accepts image_url + resolution_mode only; it rejects
    // image_size/aspect_ratio/strength, so it needs a dedicated payload.
    const isKontextEdit = isEdit && !(mask && mask.bytes) && /kontext/i.test(targetModel)
    let body
    if (isKontextEdit) {
      const rawResolutionMode = typeof job.resolutionMode === 'string' && job.resolutionMode.trim()
        ? job.resolutionMode.trim()
        : (aspectRatio || 'auto')
      const resolutionMode = /^(auto|match_input|\d+:\d+)$/i.test(rawResolutionMode) ? rawResolutionMode : 'auto'
      body = {
        prompt: promptArg,
        image_url: `data:${source.mediaType || 'image/png'};base64,${Buffer.from(source.bytes).toString('base64')}`,
        resolution_mode: resolutionMode,
      }
      if (seedArg !== undefined) body.seed = seedArg
      if (format && format !== 'png') body.output_format = format
    } else {
      body = { prompt: promptArg, image_size: falSize, num_images: 1 }
      if (seedArg !== undefined) body.seed = seedArg
      if (negativePrompt !== undefined) body.negative_prompt = negativePrompt
      if (guidanceScale !== undefined) body.guidance_scale = guidanceScale
      if (steps !== undefined) body.num_inference_steps = steps
      if (samplerName !== undefined) body.sampler_name = samplerName
      if (format !== 'png') body.output_format = format
      if (Array.isArray(job.loras) && job.loras.length > 0) {
        body.loras = job.loras.map((l) => ({
          path: l.path || l.url,
          scale: typeof l.scale === 'number' ? Math.min(2.0, Math.max(0.0, l.scale)) : 1.0,
        }))
      }
      if (isEdit) {
        body.image_url = `data:${source.mediaType || 'image/png'};base64,${Buffer.from(source.bytes).toString('base64')}`
        if (mask && mask.bytes) {
          body.mask_url = `data:${mask.mediaType || 'image/png'};base64,${Buffer.from(mask.bytes).toString('base64')}`
        }
        if (strength !== undefined) {
          body.strength = strength
        }
      } else if (job.faceReference && (job.faceReference.bytes || isHttpReferenceUrl(job.faceReference.url))) {
        // #375: Enforce model capability check before dispatching face identity anchors
        const isFaceCapable = /instant-id|face-to-many|pulid|ip-adapter|face/i.test(targetModel)
        if (!isFaceCapable) {
          throw new Error(`Model "${targetModel}" on FAL does not support face identity anchors. Use a face-capable model (e.g. fal-ai/flux-lora/face-to-many, fal-ai/instant-id) or ComfyUI with FaceID workflow.`)
        }
        // #546: only bytes or a validated http(s) URL may be sent — never a raw local path
        const refDataUri = job.faceReference.bytes
          ? `data:${job.faceReference.mediaType || 'image/png'};base64,${Buffer.from(job.faceReference.bytes).toString('base64')}`
          : job.faceReference.url
        body.image_url = refDataUri
        body.reference_image_url = refDataUri
        body.face_image_url = refDataUri
        if (job.faceStrength !== undefined) {
          body.id_weight = job.faceStrength
          body.reference_weight = job.faceStrength
        }
      } else if (job.referenceImage && (job.referenceImage.bytes || isHttpReferenceUrl(job.referenceImage.url))) {
        // #375, #458: Enforce model capability check before dispatching style reference anchors
        const isRefCapable = /instant-id|face-to-many|pulid|ip-adapter|reference|redux/i.test(targetModel)
        if (!isRefCapable) {
          throw new Error(`Model "${targetModel}" on FAL does not support reference image anchors. Use a reference-capable model (e.g. fal-ai/flux/dev/redux, fal-ai/ip-adapter) or ComfyUI.`)
        }
        // #546: only bytes or a validated http(s) URL may be sent — never a raw local path
        const refDataUri = job.referenceImage.bytes
          ? `data:${job.referenceImage.mediaType || 'image/png'};base64,${Buffer.from(job.referenceImage.bytes).toString('base64')}`
          : job.referenceImage.url
        body.image_url = refDataUri
        body.reference_image_url = refDataUri
        const refWeight = job.referenceStrength !== undefined ? job.referenceStrength : 0.75
        body.reference_weight = refWeight
        body.redux_weight = refWeight
      }
    }

    if (typeof onProgress === 'function') {
      onProgress({ stage: 'Submitting job...', progress: undefined })
    }

    const timeouts = resolveFetchTimeouts(cfg)
    const submit = await submitJob(fetchImpl, cfg.baseURL, targetModel, key, body, signal, { timeoutMs: timeouts.submit })
    const statusUrl = submit.status_url || `${cfg.baseURL}/${targetModel}/requests/${submit.request_id}/status`
    const statusBody = await pollStatus(fetchImpl, statusUrl, key, signal, cfg.pollIntervalMs, cfg.timeoutMs, onProgress, { fetchTimeoutMs: timeouts.poll })

    const resultRes = await fetchWithTimeout(fetchImpl, statusBody.response_url, {
      headers: { Authorization: falAuthHeader(key) },
      signal,
    }, { timeoutMs: timeouts.poll, label: 'FAL result fetch' })
    const result = await resultRes.json().catch(() => ({}))
    if (!resultRes.ok) {
      const detail = typeof result.detail === 'string' ? result.detail : JSON.stringify(result).slice(0, 600)
      throw new Error(`FAL result fetch failed (HTTP ${resultRes.status}): ${detail}`)
    }
    const image = result.images && result.images[0]
    if (!image || !image.url) {
      throw new Error(`FAL returned no images: ${JSON.stringify(result).slice(0, 600)}`)
    }
    // #560: SSRF-validated, size-capped download
    const { bytes } = await downloadProviderImage(fetchImpl, image.url, { signal, timeoutMs: timeouts.download })
    return {
      bytes,
      mediaType: normalizeMediaType(image.content_type, format),
      width: image.width ?? 0,
      height: image.height ?? 0,
      seed: result.seed ?? seedArg ?? 0,
      sourceUrl: image.url,
      cost: result.cost,
    }
  }
  return fal
}
