import { describe, expect, it } from 'vitest'
// @ts-expect-error plain .mjs server module without type declarations
import { applyPoolFilters as serverApply, paginatePool, parsePoolPagination } from '../../api/_poolPagination.js'
import { applyPoolFilters as clientApply, paginatePoolCards } from '../../src/utils/poolFilters'

/**
 * Parity guard for audit P0-2 phase 1: the server pagination module and its
 * client mirror must filter identically, or the pool page would show
 * different results depending on API vs static/verified mode.
 */

const cards = [
  {
    opportunity_id: 'a',
    recommendation_mode: 'STANDARD',
    facts: {
      market_code: 'BJ',
      project_name: '北京医院 CT 采购项目',
      hospital: '北京市某医院',
      lifecycle_state: 'OPEN',
      products: [{ name: 'CT', category: '影像设备', specification: '128层' }],
    },
  },
  {
    opportunity_id: 'b',
    recommendation_mode: 'LATE_WINDOW',
    facts: {
      market_code: 'TJ',
      project_name: '天津 MR 采购项目',
      buyer_name: '天津市某医院',
      product_categories: ['磁共振'],
    },
  },
  {
    opportunity_id: 'c',
    recommendation_mode: 'PRE_MARKET_SIGNAL',
    facts: {
      market_code: 'BJ',
      project_name: '放射科 DR 意向公告',
      department: '放射科',
    },
  },
  {
    opportunity_id: 'd',
    recommendation_mode: 'STANDARD',
    facts: {
      market_code: 'HE',
      project_name: '河北 DSA 采购项目',
      lifecycle_stage: 'PROCUREMENT_INTENT',
    },
  },
]

const ids = (list: Array<{ opportunity_id: string }>) => list.map((card) => card.opportunity_id)

describe('pool filter parity (server vs client mirror)', () => {
  const cases: Array<{ label: string; filters: Record<string, unknown>; expected: string[] }> = [
    { label: 'no filters', filters: {}, expected: ['a', 'b', 'c', 'd'] },
    { label: 'market subset', filters: { markets: ['BJ'] }, expected: ['a', 'c'] },
    { label: 'OPEN window excludes late + pre-market', filters: { window: 'OPEN' }, expected: ['a'] },
    { label: 'PRE_MARKET_SIGNAL by mode and lifecycle', filters: { window: 'PRE_MARKET_SIGNAL' }, expected: ['c', 'd'] },
    { label: 'LATE_WINDOW', filters: { window: 'LATE_WINDOW' }, expected: ['b'] },
    { label: 'text search in project/hospital', filters: { q: 'ct 采购' }, expected: ['a'] },
    { label: 'text search in product fields', filters: { q: '128层' }, expected: ['a'] },
    { label: 'text search in department', filters: { q: '放射科' }, expected: ['c'] },
    { label: 'combined market + window', filters: { markets: ['BJ'], window: 'OPEN' }, expected: ['a'] },
  ]

  for (const { label, filters, expected } of cases) {
    it(label, () => {
      expect(ids(serverApply(cards, filters))).toEqual(expected)
      expect(ids(clientApply(cards, filters))).toEqual(expected)
    })
  }

  it('paginates identically with totals', () => {
    const serverPage = paginatePool(cards, { limit: 2, offset: 1 })
    const clientPage = paginatePoolCards(cards, { limit: 2, offset: 1 })
    expect(ids(serverPage.page)).toEqual(['b', 'c'])
    expect(serverPage.total).toBe(4)
    expect(ids(clientPage.page)).toEqual(ids(serverPage.page))
    expect(clientPage.total).toBe(serverPage.total)
  })
})

describe('parsePoolPagination', () => {
  it('stays inactive without include_pool or without params', () => {
    expect(parsePoolPagination({})).toEqual({ active: false })
    expect(parsePoolPagination({ limit: '10' })).toEqual({ active: false })
    expect(parsePoolPagination({ include_pool: '1' })).toEqual({ active: false })
  })

  it('applies defaults when activated', () => {
    expect(parsePoolPagination({ include_pool: '1', limit: '10' })).toEqual({
      active: true,
      limit: 10,
      offset: 0,
      markets: [],
      q: '',
      window: 'ALL',
    })
  })

  it('normalizes markets and q', () => {
    const parsed = parsePoolPagination({
      include_pool: '1',
      markets: 'bj, TJ ,XX,BJ',
      q: '  CT 采购 ',
      window: 'open',
    })
    expect(parsed).toMatchObject({ active: true, markets: ['BJ', 'TJ', 'XX'], q: 'ct 采购', window: 'OPEN' })
  })

  it('rejects invalid limit/offset/window', () => {
    expect(parsePoolPagination({ include_pool: '1', limit: '0' }).error).toBe('POOL_PAGINATION_LIMIT_INVALID')
    expect(parsePoolPagination({ include_pool: '1', limit: '9999' }).error).toBe('POOL_PAGINATION_LIMIT_INVALID')
    expect(parsePoolPagination({ include_pool: '1', offset: '-1' }).error).toBe('POOL_PAGINATION_OFFSET_INVALID')
    expect(parsePoolPagination({ include_pool: '1', window: 'bogus' }).error).toBe('POOL_PAGINATION_WINDOW_INVALID')
  })
})
