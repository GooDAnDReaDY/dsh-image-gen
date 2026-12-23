// @ts-check
// semantic-router.js — Smart prompt-to-model semantic router for optimal image provider selection (#462).

import { CAPABILITY_REGISTRY, filterModelsByCapabilities, getModelEntry } from './capabilities.js'
import { calculateGenerationCost } from './cost-meter.js'
import {
  providerModelHealthKey as healthKey,
  isProviderHealthBlocked as isHealthBlocked,
  adaptiveHealthAdjustment as healthAdjustment,
  explainAdaptiveRouting as explainAdaptive,
} from './adaptive-router.js'

/**
 * Keyword rules and weights for semantic intent classification.
 */
const INTENT_RULES = {
  typography: {
    weight: 1.4,
    keywords: [
      'text', 'typography', 'font', 'fonts', 'letters', 'lettering', 'words',
      'quote', 'quotes', 'slogan', 'signboard', 'sign', 'billboard', 'banner with text',
      'book cover', 'magazine cover', 't-shirt text', 'spelled out', 'named',
      'written', 'headline', 'typographic', 'neon sign', 'street sign',
    ],
  },
  photorealism: {
    weight: 1.2,
    keywords: [
      'photo', 'photograph', 'photorealistic', 'portrait', '35mm', 'dslr',
      'raw photo', 'candid', 'skin texture', 'studio portrait', 'macro photo',
      'documentary', 'hyperrealistic', 'cinematic lighting', 'film still',
      'bokeh', 'depth of field', 'polaroid', 'kodachrome', 'national geographic',
    ],
  },
  vector_icon: {
    weight: 1.3,
    keywords: [
      'vector', 'icon', 'svg', 'flat icon', 'pictogram', 'glyph', 'clip art',
      'sticker', 'symbol', 'minimalist logo', 'app icon', 'line art',
      'monoline', 'graphic design asset', 'flat illustration', 'ui icon',
    ],
  },
  diagram_schematic: {
    weight: 1.3,
    keywords: [
      'diagram', 'schematic', 'blueprint', 'flowchart', 'floor plan',
      'architectural plan', 'wiring diagram', 'infographic', 'circuit diagram',
      'technical drawing', 'wireframe', 'system architecture', 'mindmap',
    ],
  },
  fast_draft: {
    weight: 1.1,
    keywords: [
      'draft', 'sketch', 'quick preview', 'rough', 'scribble', 'thumbnail',
      'low-fi', 'fast preview', 'doodle', 'wip', 'concept thumbnail',
    ],
  },
}

/**
 * Classifies the semantic intention of a generation prompt.
 *
 * @param {string} prompt
 * @returns {{
 *   intent: 'typography' | 'photorealism' | 'vector_icon' | 'diagram_schematic' | 'fast_draft' | 'general_art',
 *   confidence: number,
 *   reasoning: string,
 *   matchedKeywords: string[],
 *   hasQuotedText: boolean
 * }}
 */
export function classifyPromptIntent(prompt) {
  const text = String(prompt || '').toLowerCase()
  if (!text.trim()) {
    return {
      intent: 'general_art',
      confidence: 0.5,
      reasoning: 'Empty or unspecified prompt defaulted to general artistic generation.',
      matchedKeywords: [],
      hasQuotedText: false,
    }
  }

  // Check for quoted phrases (e.g. text saying "GOOD MORNING")
  const quoteRegex = /["'«»“”]([^"'«»“”]{2,})["'«»“”]/g
  const quotedMatches = []
  let match
  while ((match = quoteRegex.exec(prompt)) !== null) {
    if (match[1] && match[1].trim().length > 1) {
      quotedMatches.push(match[1].trim())
    }
  }
  const hasQuotedText = quotedMatches.length > 0

  const scores = {
    typography: hasQuotedText ? 1.8 : 0,
    photorealism: 0,
    vector_icon: 0,
    diagram_schematic: 0,
    fast_draft: 0,
  }

  const matchedKeywordsMap = {
    typography: hasQuotedText ? [`quoted_text: "${quotedMatches[0]}"`] : [],
    photorealism: [],
    vector_icon: [],
    diagram_schematic: [],
    fast_draft: [],
  }

  for (const [intent, rule] of Object.entries(INTENT_RULES)) {
    for (const kw of rule.keywords) {
      // Word boundary match or substring for compound phrases
      const regex = new RegExp(`\\b${kw.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}\\b`, 'i')
      if (regex.test(text)) {
        scores[intent] += rule.weight
        matchedKeywordsMap[intent].push(kw)
      }
    }
  }

  let topIntent = 'general_art'
  let highestScore = 0

  for (const [intent, score] of Object.entries(scores)) {
    if (score > highestScore) {
      highestScore = score
      topIntent = intent
    }
  }

  if (highestScore < 0.9) {
    return {
      intent: 'general_art',
      confidence: 0.6,
      reasoning: 'Standard artistic or conceptual scene with no strong domain-specific keywords.',
      matchedKeywords: [],
      hasQuotedText,
    }
  }

  const confidence = Math.min(0.99, +(0.5 + highestScore * 0.15).toFixed(2))
  const matchedList = matchedKeywordsMap[topIntent] || []
  let intentExplanation = ''

  switch (topIntent) {
    case 'typography':
      intentExplanation = `Detected text/lettering intent (${matchedList.join(', ')}). Requires high-fidelity typography rendering.`
      break
    case 'photorealism':
      intentExplanation = `Detected photographic realism intent (${matchedList.join(', ')}). Requires natural skin/lighting rendering.`
      break
    case 'vector_icon':
      intentExplanation = `Detected vector/icon graphic intent (${matchedList.join(', ')}). Requires flat geometric asset synthesis.`
      break
    case 'diagram_schematic':
      intentExplanation = `Detected technical schematic/diagram intent (${matchedList.join(', ')}). Requires crisp structural line work.`
      break
    case 'fast_draft':
      intentExplanation = `Detected rapid draft/sketch intent (${matchedList.join(', ')}). Requires low-latency fast generation.`
      break
    default:
      intentExplanation = 'General creative rendering.'
  }

  return {
    intent: /** @type {any} */ (topIntent),
    confidence,
    reasoning: intentExplanation,
    matchedKeywords: matchedList,
    hasQuotedText,
  }
}

/**
 * Intent -> registry capability requirements (#632).
 * `providerOrder` expresses routing preference while the registry stays the
 * single source of model metadata.
 */
const INTENT_SELECTION_RULES = {
  typography: {
    operations: ['txt2img'],
    textRendering: true,
    providerOrder: ['fal', 'gemini', 'custom'],
  },
  photorealism: {
    operations: ['txt2img'],
    preferReference: true,
    providerOrder: ['fal', 'custom', 'gemini'],
  },
  vector_icon: {
    operations: ['txt2img'],
    requiredCapability: 'vector',
    providerOrder: ['fal'],
  },
  diagram_schematic: {
    operations: ['txt2img'],
    textRendering: true,
    providerOrder: ['gemini', 'fal', 'custom'],
  },
  fast_draft: {
    operations: ['txt2img'],
    costFirst: true,
    providerOrder: [],
  },
  general_art: {
    operations: ['txt2img'],
    providerOrder: [],
  },
}

const EDIT_SELECTION_RULE = {
  operations: ['img2img'],
  referenceConditioning: true,
  providerOrder: ['fal', 'gemini', 'custom'],
}

function uniqueProviders(values) {
  const seen = new Set()
  const out = []
  for (const value of values) {
    const key = String(value || '').trim().toLowerCase()
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(key)
  }
  return out
}

function buildProviderOrder(rule, intentName, cfg, availableProviders) {
  if (rule.costFirst) return []
  const configured = cfg.provider && availableProviders.includes(cfg.provider) ? [cfg.provider] : []
  if (intentName === 'diagram_schematic') {
    return uniqueProviders(['gemini', 'fal', ...configured, ...(rule.providerOrder || []), ...availableProviders])
  }
  return uniqueProviders([...configured, ...(rule.providerOrder || []), ...availableProviders])
}

function scoreRegistryModel(model, rule, providerOrder) {
  if (rule.costFirst) {
    // Lowest absolute cost wins; registry order breaks ties.
    return -model.estimatedCostUSD * 1000
  }
  let score = 0
  const rank = providerOrder.indexOf(model.provider)
  if (rank >= 0) score += Math.max(0, 100 - rank * 20)
  if (model.tier === 'pro') score += 20
  else if (model.tier === 'economy') score += 10
  else if (model.tier === 'free') score += 5
  score -= model.estimatedCostUSD * 100
  if (rule.requiredCapability && model.capabilities.includes(rule.requiredCapability)) score += 50
  if (rule.preferReference && model.features.referenceConditioning) score += 10
  if (rule.textRendering && model.features.textRendering) score += 10
  return score
}

/**
 * Picks the highest-scoring compatible registry model for an intent.
 * Falls back through progressively weaker requirement variants so routing
 * still returns a usable model when no registry entry satisfies everything.
 */
function selectRegistryModel({ intentName, rule, cfg, availableProviders, budget, health = null }) {
  const baseRequirements = {
    operations: [...rule.operations],
    textRendering: Boolean(rule.textRendering),
    maskInpainting: Boolean(rule.maskInpainting),
    referenceConditioning: Boolean(rule.referenceConditioning),
  }
  const variants = [baseRequirements]
  if (baseRequirements.textRendering || baseRequirements.referenceConditioning || rule.requiredCapability) {
    variants.push({ operations: [...rule.operations], maskInpainting: baseRequirements.maskInpainting })
  }
  if (rule.requiredCapability) {
    variants.push({ operations: ['txt2img'] })
  }

  const registryOrder = new Map(
    CAPABILITY_REGISTRY.map((m, index) => [`${m.provider}:${m.modelId.toLowerCase()}`, index])
  )
  const providerOrder = buildProviderOrder(rule, intentName, cfg, availableProviders)

  let compatible = []
  let budgetExceeded = false

  for (const variant of variants) {
    const withBudget = Number.isFinite(budget)
      ? { ...variant, maxCost: budget }
      : variant
    let evaluated = filterModelsByCapabilities(withBudget, { configuredProviders: availableProviders })
    compatible = evaluated.filter((m) => m.compatible)
    budgetExceeded = false

    if (compatible.length === 0 && Number.isFinite(budget)) {
      // Budget too strict: fall back to the cheapest compatible model and
      // surface the overrun in the route diagnostics.
      evaluated = filterModelsByCapabilities(variant, { configuredProviders: availableProviders })
      compatible = evaluated.filter((m) => m.compatible)
      budgetExceeded = compatible.length > 0
    }

    if (compatible.length > 0) break
  }

  if (compatible.length === 0) {
    return { ok: false, selected: null, alternatives: [], budgetExceeded: false }
  }

  const healthAdjustments = new Map()
  let adaptive = null
  if (health) {
    const blocked = compatible.filter((m) => isHealthBlocked(health, m.provider, m.modelId))
    const healthy = compatible.filter((m) => !isHealthBlocked(health, m.provider, m.modelId))
    const allBlocked = blocked.length > 0 && healthy.length === 0
    const excluded = healthy.length > 0
      ? blocked.map((m) => ({ provider: m.provider, modelId: m.modelId, reason: 'cooling' }))
      : []
    if (healthy.length > 0 && blocked.length > 0) compatible = healthy
    const adjusted = []
    for (const model of compatible) {
      const key = healthKey(model.provider, model.modelId)
      const healthScore = healthAdjustment(health, model.provider, model.modelId)
      healthAdjustments.set(key, healthScore.adjustment)
      if (healthScore.reason) {
        adjusted.push({ provider: model.provider, modelId: model.modelId, delta: healthScore.adjustment, reason: healthScore.reason })
      }
    }
    const samples = Number(health.summary?.totalAttempts) || 0
    adaptive = {
      applied: true,
      samples,
      excluded,
      allBlocked,
      adjustments: adjusted,
      note: explainAdaptive(health, excluded, allBlocked, adjusted),
    }
  }

  compatible.sort((a, b) => {
    const keyA = healthKey(a.provider, a.modelId)
    const keyB = healthKey(b.provider, b.modelId)
    const scoreA = scoreRegistryModel(a, rule, providerOrder) + (healthAdjustments.get(keyA) || 0)
    const scoreB = scoreRegistryModel(b, rule, providerOrder) + (healthAdjustments.get(keyB) || 0)
    const delta = scoreB - scoreA
    if (delta !== 0) return delta
    const aIdx = registryOrder.get(keyA) ?? 0
    const bIdx = registryOrder.get(keyB) ?? 0
    return aIdx - bIdx
  })

  return {
    ok: true,
    selected: compatible[0],
    alternatives: compatible.slice(1, 4),
    budgetExceeded,
    ...(adaptive ? { adaptive } : {}),
  }
}

function estimateRouteCost(provider, model, cfg) {
  return calculateGenerationCost({
    provider,
    model,
    size: cfg.defaultSize || 'square_hd',
    count: 1,
  })
}

function formatAlternatives(candidates, cfg) {
  return (candidates || []).slice(0, 3).map((candidate) => ({
    provider: candidate.provider,
    modelId: candidate.modelId,
    displayName: candidate.displayName,
    estimatedCostUSD: estimateRouteCost(candidate.provider, candidate.modelId, cfg),
  }))
}

function explainRoute(classified, selected, rule, { isEdit, hasMask, budgetExceeded, adaptiveNote = '' }) {
  const capabilityNotes = []
  if (rule.textRendering) capabilityNotes.push('native text rendering')
  if (rule.requiredCapability === 'vector') capabilityNotes.push('vector/icon output')
  if (rule.costFirst) capabilityNotes.push('lowest estimated cost')
  if (rule.preferReference) capabilityNotes.push('reference/identity conditioning')
  if (isEdit) capabilityNotes.push(hasMask ? 'mask inpainting' : 'image-to-image editing')
  const capabilityText = capabilityNotes.length
    ? ` Matched registry capabilities: ${capabilityNotes.join(', ')}.`
    : ''
  const budgetText = budgetExceeded
    ? ' No model fit the requested maxCostUSD; the cheapest compatible model was selected.'
    : ''
  const adaptiveText = adaptiveNote ? ` ${adaptiveNote}` : ''
  return `${classified.reasoning} Selected ${selected.displayName} (${selected.provider}/${selected.modelId}) as the best registry match.${capabilityText}${budgetText}${adaptiveText}`.trim()
}

/**
 * Resolves the optimal provider and model based on classified prompt intent,
 * configured providers, and registry capabilities (#462, #632).
 *
 * @param {object} params
 * @param {string} params.prompt
 * @param {object|string} [params.intent]
 * @param {object} params.cfg
 * @param {string[]} [params.availableProviders]
 * @param {number} [params.maxCostUSD] per-image budget cap
 * @param {boolean} [params.requiresEdit] selects an edit/img2img model
 * @param {boolean} [params.hasMask] selects an inpaint-capable model
 * @param {object|null} [params.health] optional adaptive health snapshot (#673)
 * @returns {{
 *   detected_intent: string,
 *   selected_provider: string,
 *   selected_model: string,
 *   reasoning: string,
 *   confidence: number,
 *   matched_keywords: string[],
 *   auto_routed: boolean,
 *   estimatedCostUSD: number,
 *   alternatives: Array<{provider: string, modelId: string, displayName: string, estimatedCostUSD: number}>,
 *   budgetExceeded?: boolean
 * }}
 */
export function resolveOptimalProvider({
  prompt,
  intent,
  cfg = {},
  availableProviders = ['fal', 'gemini', 'custom', 'seedream', 'replicate', 'local'],
  maxCostUSD,
  requiresEdit = false,
  hasMask = false,
  health = null,
}) {
  const classified = typeof intent === 'string'
    ? {
        intent: intent || 'general_art',
        confidence: 0.8,
        reasoning: `Requested intent: ${intent || 'general_art'}.`,
        matchedKeywords: [],
        hasQuotedText: false,
      }
    : (intent || classifyPromptIntent(prompt))

  const providers = Array.isArray(availableProviders) && availableProviders.length
    ? availableProviders
    : ['fal', 'gemini', 'custom', 'seedream', 'replicate', 'local']
  const defaultProvider = cfg.provider && providers.includes(cfg.provider)
    ? cfg.provider
    : (providers[0] || 'fal')

  const isEdit = Boolean(requiresEdit)
  const rule = isEdit
    ? { ...EDIT_SELECTION_RULE, maskInpainting: Boolean(hasMask), operations: [hasMask ? 'inpaint' : 'img2img'] }
    : (INTENT_SELECTION_RULES[classified.intent] || INTENT_SELECTION_RULES.general_art)
  const intentName = isEdit ? 'edit' : classified.intent

  let budget = Infinity
  if (Number.isFinite(maxCostUSD)) budget = Math.max(0, maxCostUSD)
  else if (Number.isFinite(cfg.maxCostUSD)) budget = Math.max(0, cfg.maxCostUSD)
  else if (cfg.semanticRouting && Number.isFinite(cfg.semanticRouting.maxCostUSD)) {
    budget = Math.max(0, cfg.semanticRouting.maxCostUSD)
  }

  const registrySelection = selectRegistryModel({
    intentName,
    rule,
    cfg,
    availableProviders: providers,
    budget,
    health,
  })
  const registryAlternatives = formatAlternatives(registrySelection.alternatives, cfg)

  // Explicit per-intent user overrides always win over registry scoring.
  const customMappings = cfg.semanticRouting || cfg.semanticRouter?.mappings || {}
  if (customMappings[classified.intent]) {
    const override = customMappings[classified.intent]
    const selectedProvider = override.provider || defaultProvider
    const selectedModel = override.model || cfg.model || 'default'
    return {
      detected_intent: classified.intent,
      selected_provider: selectedProvider,
      selected_model: selectedModel,
      reasoning: `${classified.reasoning} Routed via user-configured override for "${classified.intent}".`,
      confidence: classified.confidence,
      matched_keywords: classified.matchedKeywords,
      auto_routed: true,
      estimatedCostUSD: estimateRouteCost(selectedProvider, selectedModel, cfg),
      alternatives: registryAlternatives,
    }
  }

  let selected = registrySelection.selected
  let budgetExceeded = registrySelection.budgetExceeded
  let alternatives = registrySelection.alternatives

  // General artistic prompts preserve an explicitly configured model; routing
  // only replaces it when no model was configured.
  if (!isEdit && classified.intent === 'general_art') {
    const configuredProvider = cfg.provider && providers.includes(cfg.provider) ? cfg.provider : defaultProvider
    const configuredModel = cfg.model
      || (configuredProvider === 'custom' ? cfg.customModel : undefined)
      || (configuredProvider === 'local' ? cfg.localModel : undefined)
    if (configuredModel && configuredModel !== 'auto' && !isHealthBlocked(health, configuredProvider, configuredModel)) {
      const entry = getModelEntry(configuredProvider, configuredModel)
      selected = {
        provider: configuredProvider,
        modelId: configuredModel,
        displayName: entry?.displayName || configuredModel,
        capabilities: entry?.capabilities || [],
        features: entry?.features || {},
        estimatedCostUSD: entry?.estimatedCostUSD ?? estimateRouteCost(configuredProvider, configuredModel, cfg),
      }
      alternatives = (registrySelection.alternatives || []).filter(
        (candidate) => candidate.provider !== configuredProvider || candidate.modelId !== configuredModel
      )
      budgetExceeded = false
    }
  }

  if (!selected) {
    const fallbackModel = cfg.model
      || (defaultProvider === 'custom' ? cfg.customModel : undefined)
      || 'default'
    selected = {
      provider: defaultProvider,
      modelId: fallbackModel,
      displayName: fallbackModel,
      capabilities: [],
      features: {},
      estimatedCostUSD: estimateRouteCost(defaultProvider, fallbackModel, cfg),
    }
    alternatives = []
  }

  const formattedAlternatives = formatAlternatives(alternatives, cfg)

  return {
    detected_intent: classified.intent,
    selected_provider: selected.provider,
    selected_model: selected.modelId,
    reasoning: explainRoute(classified, selected, rule, {
      isEdit,
      hasMask,
      budgetExceeded,
      adaptiveNote: registrySelection.adaptive?.note || '',
    }),
    confidence: classified.confidence,
    matched_keywords: classified.matchedKeywords,
    auto_routed: true,
    estimatedCostUSD: estimateRouteCost(selected.provider, selected.modelId, cfg),
    alternatives: formattedAlternatives,
    ...(budgetExceeded ? { budgetExceeded: true } : {}),
    ...(registrySelection.adaptive ? { adaptive: registrySelection.adaptive } : {}),
  }
}

