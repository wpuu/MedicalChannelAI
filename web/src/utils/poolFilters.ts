/**
 * Client mirror of the server pool pagination/filtering in
 * web/api/_poolPagination.js (optimization audit P0-2, phase 1). The static
 * snapshot and verified-pool client paths apply the same semantics locally
 * because their snapshot payload is already fully loaded; the API path gets
 * them from the server. Parity between the two implementations is pinned by
 * scripts/__tests__/poolPagination.test.ts — change both together.
 */

export type PoolWindowFilter = 'ALL' | 'OPEN' | 'PRE_MARKET_SIGNAL' | 'LATE_WINDOW'

export interface PoolFilters {
  markets?: readonly string[]
  q?: string
  window?: PoolWindowFilter | string
}

export interface PoolPageRequest extends PoolFilters {
  limit?: number
  offset?: number
}

interface PoolFilterCardLike {
  recommendation_mode?: unknown
  facts?: unknown
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function pushText(parts: string[], value: unknown): void {
  if (typeof value === 'string' && value) parts.push(value)
}

export function isPreMarketSignalCard(card: PoolFilterCardLike): boolean {
  if (card.recommendation_mode === 'PRE_MARKET_SIGNAL') return true
  const facts = asRecord(card.facts)
  const stage = facts.lifecycle_stage ?? facts.lifecycle_state
  return typeof stage === 'string' && stage.trim().toUpperCase() === 'PROCUREMENT_INTENT'
}

export function poolSearchText(card: PoolFilterCardLike): string {
  const facts = asRecord(card.facts)
  const parts: string[] = []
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
      const record = item as Record<string, unknown>
      for (const key of ['name', 'category', 'specification', 'product_name']) pushText(parts, record[key])
    }
  }
  return parts.join(' ').toLowerCase()
}

export function matchesPoolWindow(card: PoolFilterCardLike, window: string | undefined): boolean {
  if (!window || window === 'ALL') return true
  const preMarket = isPreMarketSignalCard(card)
  if (window === 'PRE_MARKET_SIGNAL') return preMarket
  if (window === 'LATE_WINDOW') return card.recommendation_mode === 'LATE_WINDOW'
  if (window === 'OPEN') return card.recommendation_mode !== 'LATE_WINDOW' && !preMarket
  return true
}

export function applyPoolFilters<T extends PoolFilterCardLike>(
  cards: readonly T[],
  filters: PoolFilters,
): T[] {
  const markets = new Set(filters.markets ?? [])
  const q = (filters.q ?? '').trim().toLowerCase()
  return cards.filter((card) => {
    const code = asRecord(card.facts).market_code
    if (markets.size > 0 && (typeof code !== 'string' || !markets.has(code))) return false
    if (!matchesPoolWindow(card, filters.window ?? 'ALL')) return false
    if (q && !poolSearchText(card).includes(q)) return false
    return true
  })
}

export function paginatePoolCards<T extends PoolFilterCardLike>(
  cards: readonly T[],
  request: PoolPageRequest,
): { page: T[]; total: number } {
  const filtered = applyPoolFilters(cards, request)
  const offset = request.offset ?? 0
  const limit = request.limit ?? filtered.length
  return { page: filtered.slice(offset, offset + limit), total: filtered.length }
}
