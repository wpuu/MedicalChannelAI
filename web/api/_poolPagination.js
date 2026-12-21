/**
 * Server-side opportunity-pool pagination/filtering for the pilot pool page
 * (optimization audit P0-2, phase 1). Pure functions only — no DB, no I/O —
 * so the identical semantics can be parity-tested against the client mirror
 * in src/utils/poolFilters.ts (scripts/__tests__/poolPagination.test.ts).
 *
 * Activation contract: pagination applies only when include_pool=1 AND at
 * least one of limit/offset/markets/q/window is present. The light today
 * payload (api/private.js) relies on the full pool for its procurement-intent
 * summary, so pagination params without include_pool=1 are ignored there by
 * design. Without any params the full decorated pool is returned unchanged
 * (backward compatible with existing clients).
 */

export const POOL_WINDOW_FILTERS = new Set(['ALL', 'OPEN', 'PRE_MARKET_SIGNAL', 'LATE_WINDOW'])
const POOL_MARKET_CODE_RE = /^[A-Z]{2}$/
const MAX_POOL_PAGE_LIMIT = 500
const DEFAULT_POOL_PAGE_LIMIT = 100

function firstQueryValue(query, key) {
  const raw = query?.[key]
  return Array.isArray(raw) ? raw[0] : raw
}

export function parsePoolPagination(query) {
  const includePool = firstQueryValue(query, 'include_pool') === '1'
  const hasParam = ['limit', 'offset', 'markets', 'q', 'window'].some(
    (key) => firstQueryValue(query, key) !== undefined,
  )
  if (!includePool || !hasParam) return { active: false }

  const rawLimit = firstQueryValue(query, 'limit')
  const limit = rawLimit === undefined ? DEFAULT_POOL_PAGE_LIMIT : Number.parseInt(String(rawLimit), 10)
  const rawOffset = firstQueryValue(query, 'offset')
  const offset = rawOffset === undefined ? 0 : Number.parseInt(String(rawOffset), 10)
  const window = String(firstQueryValue(query, 'window') ?? 'ALL').toUpperCase()
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_POOL_PAGE_LIMIT) {
    return { error: 'POOL_PAGINATION_LIMIT_INVALID' }
  }
  if (!Number.isInteger(offset) || offset < 0) {
    return { error: 'POOL_PAGINATION_OFFSET_INVALID' }
  }
  if (!POOL_WINDOW_FILTERS.has(window)) {
    return { error: 'POOL_PAGINATION_WINDOW_INVALID' }
  }

  const rawMarkets = firstQueryValue(query, 'markets')
  const markets =
    rawMarkets === undefined
      ? []
      : [
          ...new Set(
            String(rawMarkets)
              .split(',')
              .map((code) => code.trim().toUpperCase())
              .filter((code) => POOL_MARKET_CODE_RE.test(code)),
          ),
        ]
  const q = String(firstQueryValue(query, 'q') ?? '').trim().slice(0, 100).toLowerCase()
  return { active: true, limit, offset, markets, q, window }
}

export function isPreMarketSignalCard(card) {
  if (card?.recommendation_mode === 'PRE_MARKET_SIGNAL') return true
  // Public snapshot facts carry lifecycle_state; the frontend card shape uses
  // lifecycle_stage. Accept both so server/client filtering stay aligned.
  const stage = card?.facts?.lifecycle_stage ?? card?.facts?.lifecycle_state
  return typeof stage === 'string' && stage.trim().toUpperCase() === 'PROCUREMENT_INTENT'
}

function pushText(parts, value) {
  if (typeof value === 'string' && value) parts.push(value)
}

export function poolSearchText(card) {
  const facts = card?.facts ?? {}
  const parts = []
  for (const key of [
    'project_code',
    'project_name',
    'hospital',
    'hospital_name',
    'buyer_name',
    'department',
    'market_name',
    'region',
  ]) {
    pushText(parts, facts[key])
  }
  if (Array.isArray(facts.product_categories)) {
    for (const value of facts.product_categories) pushText(parts, value)
  }
  const items = [
    ...(Array.isArray(facts.products) ? facts.products : []),
    ...(Array.isArray(facts.product_items) ? facts.product_items : []),
  ]
  for (const item of items) {
    if (typeof item === 'string') {
      pushText(parts, item)
    } else if (item && typeof item === 'object') {
      for (const key of ['name', 'category', 'specification', 'product_name']) pushText(parts, item[key])
    }
  }
  return parts.join(' ').toLowerCase()
}

export function matchesPoolWindow(card, window) {
  if (!window || window === 'ALL') return true
  const preMarket = isPreMarketSignalCard(card)
  if (window === 'PRE_MARKET_SIGNAL') return preMarket
  if (window === 'LATE_WINDOW') return card?.recommendation_mode === 'LATE_WINDOW'
  if (window === 'OPEN') return card?.recommendation_mode !== 'LATE_WINDOW' && !preMarket
  return true
}

export function applyPoolFilters(cards, filters) {
  const markets = new Set(filters?.markets ?? [])
  const q = filters?.q ?? ''
  return (cards ?? []).filter((card) => {
    const code = card?.facts?.market_code
    if (markets.size > 0 && (typeof code !== 'string' || !markets.has(code))) return false
    if (!matchesPoolWindow(card, filters?.window ?? 'ALL')) return false
    if (q && !poolSearchText(card).includes(q)) return false
    return true
  })
}

export function paginatePool(cards, filters) {
  const filtered = applyPoolFilters(cards, filters)
  const offset = filters?.offset ?? 0
  const limit = filters?.limit ?? filtered.length
  return { page: filtered.slice(offset, offset + limit), total: filtered.length }
}
