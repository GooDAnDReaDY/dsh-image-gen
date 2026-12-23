// lib/quality-autopilot.js — bounded defect-aware retry policy and reporting for Quality Gate (#672).
// Pure helpers only: no I/O, no paid work; generation/quality-gate own the actual retries.

export const DEFAULT_AUTOPILOT_MIN_SCORE = 0.5
export const AUTOPILOT_CORRECTIVE_SUFFIX = ', crisp focus, clean details, high quality, no artifacts'

const RESEED_DEFECTS = new Set(['blank_or_solid_frame', 'corrupt_buffer'])

/** Clamp a configured/argument quality threshold to [0, 1]; invalid values use the legacy 0.5 threshold. */
export function clampQualityThreshold(value, fallback = DEFAULT_AUTOPILOT_MIN_SCORE) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(1, n))
}

/**
 * Defect -> retry strategy. Blank/corrupt frames reseed (a deterministic bad frame
 * is retried with a different seed); low-score or vision-rejected images keep the
 * seed and add a corrective prompt suffix so the same seed is not repeated verbatim.
 */
export function pickAutopilotRetry(report) {
  const defect = String(report?.defect || '')
  if (RESEED_DEFECTS.has(defect)) {
    return { strategy: 'reseed', seedMode: 'new', promptSuffix: '', reason: `Reseeding after ${defect}` }
  }
  if (defect === 'low_score' || defect === 'vision_rejected') {
    return {
      strategy: 'correct',
      seedMode: 'same',
      promptSuffix: AUTOPILOT_CORRECTIVE_SUFFIX,
      reason: `Corrective prompt after ${defect}`,
    }
  }
  return { strategy: 'reseed', seedMode: 'new', promptSuffix: '', reason: `Reseeding after ${defect || 'quality_failure'}` }
}

/** Returns true when candidate should replace currentBest (passed beats failed, then higher score, earlier wins ties). */
export function isBetterAutopilotAttempt(candidate, currentBest) {
  if (!currentBest) return true
  const candidatePassed = candidate?.passed === true
  const bestPassed = currentBest?.passed === true
  if (candidatePassed !== bestPassed) return candidatePassed
  const candidateScore = Number(candidate?.score)
  const bestScore = Number(currentBest?.score)
  if (Number.isFinite(candidateScore) && Number.isFinite(bestScore) && candidateScore !== bestScore) {
    return candidateScore > bestScore
  }
  return false
}

export function buildQualitySummary(qualityReport, totalAttempts) {
  return {
    score: qualityReport?.bestScore ?? qualityReport?.score,
    passed: qualityReport?.passed,
    attempts: totalAttempts,
    rerolls: qualityReport?.rerolls,
  }
}

/** Compact markdown line for generate_image summaries when the autopilot made more than one attempt. */
export function buildAutopilotMarkdown(report) {
  if (!report || !report.autopilot) return ''
  const log = Array.isArray(report.attemptsLog) ? report.attemptsLog : []
  if (log.length <= 1) return ''
  const parts = [`${log.length} attempt${log.length === 1 ? '' : 's'}`]
  if (typeof report.bestScore === 'number') parts.push(`best score ${report.bestScore}`)
  if (report.exhausted) parts.push('exhausted')
  const strategies = [...new Set(log.map((entry) => entry.strategy).filter(Boolean))]
  if (strategies.length) parts.push(`strategies: ${strategies.join(', ')}`)
  const selected = report.bestAttempt || log.length
  return `\n> 🛠️ **Quality Autopilot**: ${parts.join(' · ')} (selected attempt ${selected}).`
}
