// lib/spend-route.js — Budget dashboard data (#628).
// Aggregates the durable generation history (cost/provider/model/createdAt)
// and today's spend record so the settings Budget tab can render totals,
// a 7-day series and provider/model breakdowns without a second store.

import {
  isTrustedLocalRequest,
  getRouteRejectionStatus,
  getConnection,
  safeJsonHandler,
} from './security.js'
import { readHistory } from './history.js'
import { loadDailySpend } from './cost-meter.js'

const HISTORY_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000
const RECENT_LIMIT = 10

function toTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const parsed = Date.parse(String(value || ''))
  return Number.isFinite(parsed) ? parsed : null
}

function dayKey(timestamp) {
  return new Date(timestamp).toISOString().slice(0, 10)
}

function addTo(map, key, cost) {
  const row = map.get(key) || { cost: 0, count: 0 }
  row.cost = +(row.cost + cost).toFixed(4)
  row.count += 1
  map.set(key, row)
}

/**
 * Builds the budget summary from history entries (#628).
 * Exported for behavior tests; the route only adds auth and JSON framing.
 *
 * @param {Array<object>} entries history entries
 * @param {{ now?: number, days?: number }} [options]
 * @returns {{ history: Array<{date:string,totalSpendUsd:number,generations:number}>, byProvider: Array<object>, byModel: Array<object>, recent: Array<object>, entriesScanned: number }}
 */
export function buildSpendSummary(entries, { now = Date.now(), days = HISTORY_DAYS } = {}) {
  const cutoff = now - days * DAY_MS
  const series = new Map()
  for (let i = days - 1; i >= 0; i--) {
    series.set(dayKey(now - i * DAY_MS), { totalSpendUsd: 0, generations: 0 })
  }

  const byProviderMap = new Map()
  const byModelMap = new Map()
  const recent = []
  let entriesScanned = 0

  for (const entry of Array.isArray(entries) ? entries : []) {
    const ts = toTimestamp(entry?.createdAt)
    if (ts === null || ts < cutoff || ts > now + DAY_MS) continue
    entriesScanned += 1
    const cost = Math.max(0, Number(entry?.cost) || 0)
    const provider = typeof entry?.provider === 'string' && entry.provider ? entry.provider : 'unknown'
    const model = typeof entry?.model === 'string' && entry.model ? entry.model : 'default'

    const bucket = series.get(dayKey(ts))
    if (bucket) {
      bucket.totalSpendUsd = +(bucket.totalSpendUsd + cost).toFixed(4)
      bucket.generations += 1
    }
    addTo(byProviderMap, provider, cost)
    addTo(byModelMap, `${provider}/${model}`, cost)

    if (cost > 0) {
      recent.push({
        id: entry?.attachmentId || entry?.id || '',
        prompt: String(entry?.prompt || '').slice(0, 160),
        provider,
        model,
        cost,
        createdAt: entry?.createdAt || '',
      })
    }
  }

  const history = [...series.entries()].map(([date, v]) => ({
    date,
    totalSpendUsd: v.totalSpendUsd,
    generations: v.generations,
  }))

  const byProvider = [...byProviderMap.entries()]
    .map(([provider, v]) => ({ provider, cost: v.cost, count: v.count }))
    .sort((a, b) => b.cost - a.cost)

  const byModel = [...byModelMap.entries()]
    .map(([key, v]) => {
      const [provider, ...rest] = key.split('/')
      return { provider, model: rest.join('/') || 'default', cost: v.cost, count: v.count }
    })
    .sort((a, b) => b.cost - a.cost)
    .slice(0, 20)

  recent.sort((a, b) => b.cost - a.cost)

  return {
    history,
    byProvider,
    byModel,
    recent: recent.slice(0, RECENT_LIMIT),
    entriesScanned,
  }
}

/** Registers GET /dsh-image-gen/spend. */
export function registerSpendRoute(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-image-gen/spend',
    handler: safeJsonHandler(async (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'GET only' }))
        return
      }
      if (!isTrustedLocalRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'forbidden' }))
        return
      }
      const rejection = getRouteRejectionStatus(req, { connection: getConnection(ctx) })
      if (rejection !== undefined) {
        res.writeHead(rejection, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' }))
        return
      }
      try {
        const entries = await readHistory()
        const summary = buildSpendSummary(entries)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          days: HISTORY_DAYS,
          today: loadDailySpend(),
          ...summary,
        }))
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: err?.message || 'spend aggregation failed' }))
      }
    }, ctx),
  }), 'dsh-image-gen: spend route')
}
