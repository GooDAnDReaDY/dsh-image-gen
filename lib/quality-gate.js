// lib/quality-gate.js
// Automatic Quality Gate and Silent Re-roll Engine (#166, #353)

import { estimateSharpnessAndVariance } from './providers.js'
import {
  DEFAULT_AUTOPILOT_MIN_SCORE,
  clampQualityThreshold,
  pickAutopilotRetry,
  isBetterAutopilotAttempt,
} from './quality-autopilot.js'

/**
 * Inspects generated image bytes for visual defects, blank frames, or low entropy.
 *
 * @param {Buffer|Uint8Array} bytes - Image bytes
 * @param {Object} [options]
 * @param {Object} [options.ctx] - Cordis context for vision bridge integration
 * @param {string} [options.prompt] - Prompt used for generation
 * @returns {Promise<{ passed: boolean, score: number, defect: string|null, details: Object }>}
 */
export async function evaluateImageQuality(bytes, { ctx, prompt } = {}) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || [])

  // 1. Minimum buffer check
  if (!buf || buf.length < 8) {
    return {
      passed: false,
      score: 0,
      defect: 'corrupt_buffer',
      details: { reason: 'Buffer size is too small or corrupt (< 8 bytes)', size: buf.length },
    }
  }

  // 2. Laplacian-like sharpness / variance test on decoded raster pixels (#371)
  const heuristic = await estimateSharpnessAndVariance(buf)
  if (!heuristic.passed || heuristic.isBlank) {
    const isCorrupt = heuristic.reason === 'Unsupported or corrupt image data' || heuristic.reason === 'Empty or corrupt image buffer'
    return {
      passed: false,
      score: heuristic.score || 0.1,
      defect: isCorrupt ? 'corrupt_buffer' : 'blank_or_solid_frame',
      details: heuristic,
    }
  }

  // 3. Vision bridge integration (if available and loaded in ctx)
  let visionVerdict = null
  try {
    const visionBridge = ctx && (ctx.get?.('dsh-vision-bridge') || ctx['dsh-vision-bridge'])
    if (visionBridge && typeof visionBridge.inspectQuality === 'function') {
      visionVerdict = await visionBridge.inspectQuality({ bytes: buf, prompt })
      if (visionVerdict && visionVerdict.passed === false) {
        return {
          passed: false,
          score: visionVerdict.score ?? 0.3,
          defect: visionVerdict.defect || 'vision_rejected',
          details: { heuristic, vision: visionVerdict },
        }
      }
    }
  } catch (err) {
    // Non-fatal: if vision bridge fails or throws, fallback gracefully to heuristic result
    visionVerdict = { error: err.message }
  }

  return {
    passed: true,
    score: heuristic.score,
    defect: null,
    details: {
      heuristic,
      ...(visionVerdict ? { vision: visionVerdict } : {}),
    },
  }
}

/**
 * Runs a generation job with bounded quality auto-retry (#353, #672).
 *
 * @param {Function} generateFn - Async function (seed, attemptContext) => Promise<generated>
 * @param {Object} options
 * @param {number} options.initialSeed - Base random seed
 * @param {boolean} [options.enabled=true] - Whether quality gate is enabled
 * @param {number} [options.maxRerolls=2] - Maximum silent retry attempts
 * @param {Object} [options.ctx] - Cordis context
 * @param {string} [options.prompt] - Text prompt
 * @param {Function} [options.logger] - Optional logger callback
 * @param {number} [options.minScore=0.5] - Minimum acceptable quality score (0..1)
 * @param {boolean} [options.autopilot=true] - Use defect-aware retry strategies and best-attempt selection
 * @returns {Promise<{ generated: Object, qualityReport: Object }>}
 */
export async function executeWithQualityGate(generateFn, {
  initialSeed,
  enabled = true,
  maxRerolls = 2,
  ctx,
  prompt,
  logger = () => {},
  minScore = DEFAULT_AUTOPILOT_MIN_SCORE,
  autopilot = true,
}) {
  let currentSeed = initialSeed !== undefined ? initialSeed : Math.floor(Math.random() * 1000000)
  const threshold = clampQualityThreshold(minScore)
  const extraAttempts = Math.max(0, Math.floor(Number(maxRerolls) || 0))
  const maxAttempts = enabled ? extraAttempts + 1 : 1
  const attemptsLog = []
  let rerolls = 0
  let lastReport = null
  let lastGenerated = null
  let bestGenerated = null
  let bestReport = null
  let retryPlan = null

  const selectBest = () => {
    for (const entry of attemptsLog) {
      entry.kept = Boolean(bestReport && entry.attempt === bestReport.attempt)
    }
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let generated
    try {
      generated = await generateFn(currentSeed, {
        attempt,
        maxAttempts,
        previousReport: lastReport,
        retryPlan,
        promptSuffix: retryPlan?.promptSuffix || '',
        minScore: threshold,
        autopilot: Boolean(autopilot),
      })
    } catch (err) {
      // #353: If a subsequent re-roll exceeds budget, abort further retries and preserve the best output
      if (bestGenerated && (err.message?.includes('budget exceeded') || err.message?.includes('Daily image generation budget'))) {
        logger(`Quality autopilot halted by budget limit: ${err.message}`)
        selectBest()
        return {
          generated: bestGenerated,
          qualityReport: {
            ...bestReport,
            rerolls,
            exhausted: true,
            budgetExceeded: true,
            attemptsLog,
            bestAttempt: bestReport?.attempt,
            bestScore: bestReport?.score,
            threshold,
            autopilot: Boolean(autopilot),
          },
        }
      }
      throw err
    }
    lastGenerated = generated
    if (!enabled) {
      return {
        generated,
        qualityReport: {
          passed: true, score: 1.0, rerolls: 0, skipped: true,
          attemptsLog: [], threshold, autopilot: Boolean(autopilot),
        },
      }
    }

    const evaluation = await evaluateImageQuality(generated.bytes, { ctx, prompt })
    const belowThreshold = evaluation.passed && evaluation.score < threshold
    const passed = evaluation.passed && !belowThreshold
    const defect = evaluation.passed ? (belowThreshold ? 'low_score' : null) : evaluation.defect
    const report = {
      passed,
      score: evaluation.score,
      defect,
      details: evaluation.details,
      rerolls,
      seedUsed: currentSeed,
      threshold,
      autopilot: Boolean(autopilot),
      attempt,
    }
    lastReport = report
    if (!bestReport || isBetterAutopilotAttempt(report, bestReport)) {
      bestGenerated = generated
      bestReport = report
    }
    const logEntry = { attempt, seed: currentSeed, score: evaluation.score, passed, defect, kept: false }
    if (passed) {
      attemptsLog.push(logEntry)
      selectBest()
      return {
        generated,
        qualityReport: { ...report, attemptsLog, bestAttempt: attempt, bestScore: report.score },
      }
    }
    if (attempt < maxAttempts) {
      const plan = autopilot
        ? pickAutopilotRetry(report)
        : { strategy: 'reseed', seedMode: 'new', promptSuffix: '', reason: 'Reseeding after quality failure' }
      logEntry.strategy = plan.strategy
      logEntry.strategyReason = plan.reason
      attemptsLog.push(logEntry)
      lastReport = { ...report, strategy: plan.strategy, strategyReason: plan.reason }
      retryPlan = plan
      if (plan.seedMode === 'new') currentSeed = (currentSeed + 1013) % 2147483647
      rerolls++
      logger(`Quality gate failed (${defect}, score: ${evaluation.score}). Autopilot ${plan.strategy} attempt ${rerolls}/${extraAttempts}...`)
    } else {
      attemptsLog.push(logEntry)
    }
  }

  if (!bestReport) {
    return {
      generated: lastGenerated,
      qualityReport: {
        passed: true, score: 1.0, rerolls: 0, skipped: true,
        attemptsLog, threshold, autopilot: Boolean(autopilot),
      },
    }
  }
  selectBest()
  return {
    generated: bestGenerated,
    qualityReport: {
      ...bestReport,
      rerolls,
      exhausted: true,
      attemptsLog,
      bestAttempt: bestReport.attempt,
      bestScore: bestReport.score,
      threshold,
      autopilot: Boolean(autopilot),
    },
  }
}
