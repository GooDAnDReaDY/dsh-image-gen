function mapPixelsToRatio(px) {
  if (!px || px.length < 2) return '1:1'
  const [w, h] = px
  const r = w / h
  if (Math.abs(r - 1) < 0.05) return '1:1'
  if (Math.abs(r - 16 / 9) < 0.05) return '16:9'
  if (Math.abs(r - 9 / 16) < 0.05) return '9:16'
  if (Math.abs(r - 4 / 3) < 0.05) return '4:3'
  if (Math.abs(r - 3 / 4) < 0.05) return '3:4'
  if (Math.abs(r - 3 / 2) < 0.05) return '3:2'
  if (Math.abs(r - 2 / 3) < 0.05) return '2:3'
  return '1:1'
}

import {
  normalizeMediaType,
  estimateCost,
  pxSize,
  calculateBackoff,
  ASPECT_RATIOS,
  referencePayloadForProvider,
  downloadProviderImage,
  fetchWithTimeout,
  resolveFetchTimeouts,
  abortableDelay,
} from '../shared-helpers.js'

/**
 * @param {fetchImpl: Function, resolveKey: Function, cfg: object} deps
 * @param {prompt?: string, size?: string, format?: string, seed?: number, signal?: AbortSignal,
 *   negativePrompt?: string, guidanceScale?: number, source?: object, mask?: object, strength?: number,
 *   quality?: string, style?: string, aspectPixels?: number[], aspectRatio?: string} job
 */
export function createReplicateGenerator(deps, job) {
  const { fetchImpl, resolveKey, cfg } = deps
  const { prompt, size, format, seed, signal, negativePrompt, guidanceScale, steps, samplerName, source, mask, strength, quality, style, aspectPixels, aspectRatio } = job

  async function replicate(seedArg = seed, promptArg = prompt) {
    const key = await resolveKey(cfg.replicateKeyEnv || 'REPLICATE_API_TOKEN')
    if (!key) throw new Error('Replicate API token is not configured (Settings → Image generation → replicateKeyEnv)')
    const model = cfg.replicateModel || 'black-forest-labs/flux-schnell'
    const [width, height] = pxSize(aspectPixels, size)
    const body = {
      input: {
        prompt: promptArg,
        aspect_ratio: aspectRatio || (aspectPixels ? mapPixelsToRatio(aspectPixels) : (ASPECT_RATIOS[size] || '1:1')),
        seed: seedArg,
        ...(negativePrompt ? { negative_prompt: negativePrompt } : {}),
        ...(guidanceScale !== undefined ? { guidance_scale: guidanceScale, guidance: guidanceScale } : {}),
        ...(steps !== undefined ? { num_inference_steps: steps } : {}),
        ...(samplerName ? { scheduler: samplerName, sampler_name: samplerName } : {}),
        ...(source && source.bytes ? {
          image: `data:${source.mediaType || 'image/png'};base64,${Buffer.from(source.bytes).toString('base64')}`,
          ...(mask && mask.bytes ? { mask: `data:${mask.mediaType || 'image/png'};base64,${Buffer.from(mask.bytes).toString('base64')}` } : {}),
          ...(strength !== undefined ? { prompt_strength: strength } : {}),
        } : (job.faceReference || job.referenceImage) ? {
          // #546: bytes → data URI; only http(s) URLs otherwise — never a local path
          face_image: referencePayloadForProvider(job.faceReference || job.referenceImage),
          id_weight: job.faceStrength ?? 0.75,
        } : {}),
      },
    }
    const timeouts = resolveFetchTimeouts(cfg)
    const res = await fetchWithTimeout(fetchImpl, `https://api.replicate.com/v1/models/${model}/predictions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    }, { timeoutMs: timeouts.submit, label: 'Replicate submit' })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new Error(`Replicate submit failed (HTTP ${res.status}): ${data.detail || JSON.stringify(data).slice(0, 300)}`)
    }
    let pred = data
    if (pred.status !== 'succeeded') {
      const pollUrl = pred.urls?.get || `https://api.replicate.com/v1/predictions/${pred.id}`
      const deadline = Date.now() + (cfg.timeoutMs || 180000)
      let attempt = 0
      while (pred.status !== 'succeeded') {
        if (signal?.aborted) throw new Error('Replicate generation cancelled')
        if (Date.now() > deadline) throw new Error('Replicate generation timed out')
        if (pred.status === 'failed' || pred.status === 'canceled') {
          throw new Error(`Replicate failed: ${pred.error || 'unknown error'}`)
        }
        const repDelay = calculateBackoff(attempt++, cfg.pollIntervalMs || 1000, 5000)
        // #608: sleep is abort-aware and registers/removes exactly one listener per wait
        await abortableDelay(repDelay, signal)
        if (signal?.aborted) throw new Error('Replicate generation cancelled')
        const pRes = await fetchWithTimeout(fetchImpl, pollUrl, {
          headers: { Authorization: `Bearer ${key}` },
          signal,
        }, { timeoutMs: timeouts.poll, label: 'Replicate poll' })
        const predData = await pRes.json().catch(() => ({}))
        if (!pRes.ok) {
          const detail = typeof predData.detail === 'string'
            ? predData.detail
            : JSON.stringify(predData).slice(0, 300)
          throw new Error(`Replicate poll failed (HTTP ${pRes.status}): ${detail}`)
        }
        pred = predData
      }
    }
    const output = Array.isArray(pred.output) ? pred.output[0] : pred.output
    if (!output) throw new Error('Replicate returned no image output')
    // #560: SSRF-validated, size-capped download
    const { bytes, res: dl } = await downloadProviderImage(fetchImpl, output, {
      signal,
      timeoutMs: timeouts.download,
    })
    return {
      bytes,
      mediaType: normalizeMediaType(dl.headers?.get?.('content-type') || 'image/png', format),
      width,
      height,
      seed: seedArg ?? 0,
      cost: estimateCost('replicate', model),
      sourceUrl: output,
    }
  }
  return replicate
}
