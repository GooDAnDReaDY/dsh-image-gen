// lib/vault-search.js — semantic text ranking and perceptual similarity for the asset vault (#681).
// Pure helpers: no routes, no file I/O except explicit bytes passed by the caller.

import sharp from 'sharp'

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is', 'it',
  'of', 'on', 'or', 'that', 'the', 'this', 'to', 'with', 'without', 'into', 'over',
  'image', 'picture', 'photo', 'photos', 'images',
])

const SYNONYM_GROUPS = [
  ['portrait', 'headshot', 'face', 'person', 'character', 'human'],
  ['car', 'automobile', 'vehicle', 'truck'],
  ['house', 'home', 'building', 'architecture', 'cottage'],
  ['food', 'meal', 'dish', 'cuisine', 'dessert'],
  ['landscape', 'scenery', 'nature', 'outdoor', 'outdoors'],
  ['cyberpunk', 'neon', 'futuristic', 'sci-fi', 'scifi'],
  ['cat', 'kitten', 'feline'],
  ['dog', 'puppy', 'canine'],
  ['logo', 'icon', 'emblem', 'symbol'],
  ['poster', 'banner', 'flyer', 'advertisement'],
  ['anime', 'manga', 'cartoon'],
  ['photo', 'photograph', 'photorealistic', 'realism', 'realistic'],
  ['drawing', 'illustration', 'sketch', 'paint', 'painting'],
  ['night', 'dark', 'evening', 'midnight'],
  ['bright', 'light', 'sunny', 'daylight'],
  ['beach', 'coast', 'ocean', 'sea', 'shore'],
  ['mountain', 'mountains', 'hill', 'peak', 'alpine'],
  ['robot', 'robotic', 'android', 'machine'],
]

const CONCEPT_BY_TOKEN = new Map()
for (const group of SYNONYM_GROUPS) {
  for (const token of group) CONCEPT_BY_TOKEN.set(token, group)
}

function normalizeToken(value) {
  let token = String(value || '').toLowerCase().replace(/[^a-z0-9\u0400-\u04ff-]+/g, '')
  if (token.endsWith("'s")) token = token.slice(0, -2)
  if (token.length > 4 && token.endsWith('ies')) token = token.slice(0, -3) + 'y'
  else if (token.length > 4 && token.endsWith('es') && !token.endsWith('ses')) token = token.slice(0, -2)
  else if (token.length > 4 && token.endsWith('s') && !token.endsWith('ss')) token = token.slice(0, -1)
  return token
}

function queryTerms(query) {
  const raw = String(query || '').trim().toLowerCase()
  const tokens = raw.split(/[^a-z0-9\u0400-\u04ff'-]+/g).map(normalizeToken).filter((token) => token.length > 1 && !STOPWORDS.has(token))
  const terms = new Set(tokens)
  for (const token of tokens) {
    const group = CONCEPT_BY_TOKEN.get(token)
    if (group) for (const alias of group) terms.add(alias)
  }
  return { tokens: [...new Set(tokens)], terms: [...terms], phrase: raw }
}

/**
 * Scores one vault/history entry against a user query.
 * Prompt matches weigh most; provider/model/style/aspect are supporting signals.
 */
export function scoreVaultEntry(entry, query) {
  if (!entry || typeof entry !== 'object') return { score: 0, reasons: [] }
  const { tokens, terms, phrase } = queryTerms(query)
  if (!tokens.length) return { score: 0, reasons: [] }

  const prompt = String(entry.prompt || entry.originalPrompt || '').toLowerCase()
  const provider = String(entry.provider || '').toLowerCase()
  const model = String(entry.model || '').toLowerCase()
  const style = String(entry.style || entry.style_preset || entry.stylePreset || '').toLowerCase()
  const aspect = String(entry.aspectRatio || entry.aspect_ratio || '').toLowerCase()
  let score = 0
  const matched = new Set()

  if (phrase && phrase.length > 2 && prompt.includes(phrase)) {
    score += 8
    matched.add(phrase)
  }

  const primaryHit = tokens.some((token) => prompt.includes(token) || provider.includes(token) || model.includes(token) || style.includes(token))
  for (const term of terms) {
    if (!tokens.includes(term) && primaryHit) continue
    let hit = false
    if (prompt.includes(term)) {
      score += term.includes(' ') ? 4 : 3
      hit = true
    }
    if (provider === term || provider.includes(term)) {
      score += 1
      hit = true
    }
    if (model.includes(term)) {
      score += 1
      hit = true
    }
    if (style === term || style.includes(term)) {
      score += 1
      hit = true
    }
    if (aspect && aspect.includes(term)) {
      score += 0.5
      hit = true
    }
    if (hit) matched.add(term)
  }

  // Reward coverage of the user's own tokens; synonyms alone must still add value.
  const matchedPrimary = tokens.filter((token) => matched.has(token) || prompt.includes(token)).length
  score += (matchedPrimary / tokens.length) * 2
  return { score: Math.round(score * 1000) / 1000, reasons: [...matched] }
}

/** Rank entries by semantic relevance; empty query returns null (caller keeps legacy order). */
export function rankVaultEntries(entries, query) {
  if (!String(query || '').trim()) return null
  return (Array.isArray(entries) ? entries : [])
    .map((entry) => {
      const result = scoreVaultEntry(entry, query)
      return { entry: { ...entry, matchScore: result.score, matchReasons: result.reasons }, score: result.score }
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || (Date.parse(b.entry.createdAt || 0) || 0) - (Date.parse(a.entry.createdAt || 0) || 0))
    .map((item) => item.entry)
}

/** 64-bit difference hash (dHash) rendered as 16 lowercase hex chars. */
export async function computeDHash(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || [])
  if (!buf.length) throw new Error('Cannot hash empty image bytes')
  const { data } = await sharp(buf).grayscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true })
  let bits = ''
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      bits += (data[y * 9 + x] > data[y * 9 + x + 1]) ? '1' : '0'
    }
  }
  return BigInt('0b' + bits).toString(16).padStart(16, '0')
}

export function hammingDistance(hashA, hashB) {
  if (!/^[0-9a-f]{1,16}$/i.test(String(hashA)) || !/^[0-9a-f]{1,16}$/i.test(String(hashB))) return 64
  let value = BigInt('0x' + hashA) ^ BigInt('0x' + hashB)
  let distance = 0
  while (value > 0n) {
    distance += Number(value & 1n)
    value >>= 1n
  }
  return distance
}

/** Adds similarityScore (0..1) and sorts candidates by visual closeness to targetHash. */
export function rankBySimilarity(items, targetHash) {
  return (Array.isArray(items) ? items : [])
    .map((item) => {
      if (!item || !item.hash) return null
      const similarityScore = Math.round((1 - hammingDistance(item.hash, targetHash) / 64) * 10000) / 10000
      const { hash: _hash, ...safe } = item
      return { ...safe, similarityScore }
    })
    .filter((item) => item && item.similarityScore >= 0.5)
    .sort((a, b) => b.similarityScore - a.similarityScore)
}
