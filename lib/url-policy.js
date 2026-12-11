// lib/url-policy.js
// Provider base-URL policy (#474, #600): scheme/credential checks, cloud
// metadata and private-network rules shared by the HTTP settings route and the
// settings-service adapter. Extracted from security.js.

import { CLOUD_METADATA_IPS, isLoopbackAddress, isPrivateLanAddress, normalizeIpLiteral } from './net-address.js'

const TRUSTED_AI_HOST_PATTERNS = [
  /(^|\.)fal\.(run|ai)$/i,
  /(^|\.)openai\.com$/i,
  /(^|\.)groq\.com$/i,
  /(^|\.)together\.(xyz|ai)$/i,
  /(^|\.)mistral\.ai$/i,
  /(^|\.)deepseek\.com$/i,
  /(^|\.)anthropic\.com$/i,
  /(^|\.)openrouter\.ai$/i,
  /(^|\.)siliconflow\.cn$/i,
  /(^|\.)replicate\.com$/i,
  /(^|\.)volc(es|engine)\.com$/i,
]

/**
 * Validates provider URL configurations against SSRF, credential exfiltration,
 * protocol smuggling, and cloud metadata access (#474).
 *
 * @param {string} field Config field name (e.g. 'baseURL', 'customBaseURL')
 * @param {string} urlString Target URL string
 * @param {{ allowCustomBaseUrl?: boolean }} [options]
 * @returns {string} Normalized trimmed URL
 * @throws {Error} If URL is invalid, unsafe, or targets unauthorized domains
 */
export function validateProviderBaseUrl(field, urlString, options = {}) {
  if (!urlString || typeof urlString !== 'string') {
    throw new Error(`Field "${field}" must be a non-empty URL string`)
  }
  const trimmed = urlString.trim()
  if (!trimmed) {
    throw new Error(`Field "${field}" must not be empty`)
  }

  let parsed
  try {
    parsed = new URL(trimmed)
  } catch (_err) {
    throw new Error(`Field "${field}" is not a valid URL: "${trimmed}"`)
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Field "${field}" has unsafe protocol "${parsed.protocol}". Only "http:" and "https:" are allowed.`)
  }

  if (parsed.username || parsed.password) {
    throw new Error(`Field "${field}" must not include embedded credentials in URL authority`)
  }

  const hostname = normalizeIpLiteral(parsed.hostname)
  if (!hostname) {
    throw new Error(`Field "${field}" is missing hostname`)
  }

  // Block cloud metadata addresses and link-local targets, including
  // IPv4-mapped IPv6 spellings (#599).
  if (CLOUD_METADATA_IPS.has(hostname) || hostname.startsWith('169.254.') || hostname.startsWith('fe80:')) {
    throw new Error(`Field "${field}" is forbidden from targeting cloud metadata or link-local address "${hostname}"`)
  }

  const isLoopback = isLoopbackAddress(hostname)
  const isLan = isPrivateLanAddress(hostname)
  const allowCustom = Boolean(options?.allowCustomBaseUrl)

  if (field === 'geminiBaseURL') {
    const isOfficialGoogle = /(^|\.)googleapis\.com$/i.test(hostname) || /(^|\.)google\.com$/i.test(hostname)
    if (!isOfficialGoogle && !isLoopback && !isLan && !allowCustom) {
      throw new Error(`Field "geminiBaseURL" must target an official Google API domain (*.googleapis.com, *.google.com) or loopback, got "${hostname}". Set allowCustomBaseUrl to true to permit relay endpoints.`)
    }
    return trimmed
  }

  if (field === 'baseURL') {
    const isOfficialFal = /(^|\.)fal\.(run|ai)$/i.test(hostname)
    if (!isOfficialFal && !isLoopback && !allowCustom) {
      throw new Error(`Field "baseURL" must target an official FAL domain (*.fal.run, *.fal.ai) or loopback, got "${hostname}". Set allowCustomBaseUrl to true to permit custom endpoints.`)
    }
    return trimmed
  }

  if (field === 'seedreamBaseURL') {
    const isOfficialVolces = /(^|\.)volc(es|engine)\.com$/i.test(hostname)
    if (!isOfficialVolces && !isLoopback && !allowCustom) {
      throw new Error(`Field "seedreamBaseURL" must target Volcengine domain (*.volces.com, *.volcengine.com) or loopback, got "${hostname}". Set allowCustomBaseUrl to true to permit custom endpoints.`)
    }
    return trimmed
  }

  if (field === 'localBaseURL' || field === 'localComfyUrl' || field === 'localA1111Url') {
    if (!isLoopback && !isLan) {
      throw new Error(`Field "${field}" must target loopback or private LAN address, got "${hostname}".`)
    }
    return trimmed
  }

  if (field === 'customBaseURL') {
    const isKnownAi = TRUSTED_AI_HOST_PATTERNS.some((pat) => pat.test(hostname))
    if (!isKnownAi && !isLoopback && !isLan && !allowCustom) {
      throw new Error(`Field "customBaseURL" domain "${hostname}" is not in trusted AI provider allowlist. Set allowCustomBaseUrl to true in settings to permit arbitrary external endpoints.`)
    }
    return trimmed
  }

  return trimmed
}

/** Config fields that carry provider base URLs and must pass validateProviderBaseUrl. */
export const CONFIG_URL_FIELDS = Object.freeze([
  'baseURL',
  'customBaseURL',
  'seedreamBaseURL',
  'geminiBaseURL',
  'localBaseURL',
  'localComfyUrl',
  'localA1111Url',
])

/** Normalizes boolean flags that may arrive as booleans or strings from settings forms. */
export function isTruthyFlag(value) {
  if (value === true || value === 1) return true
  if (typeof value === 'string') return value.trim().toLowerCase() === 'true' || value.trim() === '1'
  return false
}

/**
 * Validates every provider base URL in a config object (#600).
 * Mutates and returns the object so both the HTTP PUT path and the settings
 * service adapter apply the same SSRF policy from a single place.
 *
 * @param {object} raw Config object
 * @param {{ allowCustomBaseUrl?: boolean }} [options]
 * @returns {object} the same config with validated/normalized URL fields
 * @throws {Error} when a URL violates the provider base URL policy
 */
export function validateConfigBaseUrls(raw = {}, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const allowCustomBaseUrl = options.allowCustomBaseUrl !== undefined
    ? Boolean(options.allowCustomBaseUrl)
    : isTruthyFlag(raw.allowCustomBaseUrl)
  for (const field of CONFIG_URL_FIELDS) {
    const value = raw[field]
    if (typeof value === 'string' && value.trim()) {
      raw[field] = validateProviderBaseUrl(field, value, { allowCustomBaseUrl })
    }
  }
  return raw
}
