import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiTodayActionsService } from '../ApiTodayActionsService'
import { StaticSnapshotTodayActionsService } from '../StaticSnapshotTodayActionsService'
import { getVerifiedOpportunityPool } from '../verifiedOpportunityPool'
import fixture from './fixtures/snapshot.fixture.json'

/**
 * Regression guard for the milestone-L failure class: a new public-snapshot
 * field (official_notices, legal_windows, notice_suppressed_*, award_ledger)
 * must survive EVERY service chain (API / static snapshot / verified pool).
 * The three chains each have their own mapper; forgetting one used to be
 * caught only by manual inspection.
 *
 * Time is frozen at the fixture snapshot era (2026-09-29) so runtime
 * actionability and legal-window refresh are deterministic.
 */

const fixtureCard = fixture.cards[0]
const frozenNow = new Date('2026-09-29T10:00:00+08:00')

function jsonResponse(payload: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => structuredClone(payload),
  } as Response
}

beforeAll(() => {
  vi.useFakeTimers()
  vi.setSystemTime(frozenNow)
})

afterAll(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

beforeEach(() => {
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input)
    if (url.includes('/followup/')) {
      const id = decodeURIComponent(url.split('/followup/').pop() ?? '')
      return jsonResponse({
        schema_version: '0.1',
        opportunity_id: id,
        current_status: 'NEW',
        history: [],
      })
    }
    return jsonResponse(fixture)
  })
  vi.stubGlobal('fetch', fetchMock)
})

describe('public snapshot service contract', () => {
  it('API service maps official_notices, legal_windows and suppressed projects', async () => {
    const service = new ApiTodayActionsService('http://api.test')
    const result = await service.getTodayActions()

    expect(result.cards).toHaveLength(fixture.cards.length)
    expect(result.cards[0]?.official_notices).toEqual(fixtureCard.official_notices)
    expect(result.cards[0]?.legal_windows?.[0]?.deadline_date).toBe(
      fixtureCard.legal_windows[0]?.deadline_date,
    )
    expect(result.notice_suppressed_project_count).toBe(fixture.notice_suppressed_project_count)
    expect(result.notice_suppressed_projects).toEqual(fixture.notice_suppressed_projects)
    expect(result.award_ledger ?? []).toHaveLength(fixture.award_ledger.length)
    expect(result.awarded_project_count).toBe(fixture.awarded_project_count)
  })

  it('static snapshot service maps the same fields (parity with API service)', async () => {
    const service = new StaticSnapshotTodayActionsService('http://static.test/today-actions.public.json')
    const result = await service.getTodayActions()

    expect(result.cards.length).toBeGreaterThan(0)
    // Static mode reranks the pool locally, so locate the card by id rather
    // than assuming fixture order survives derivePool().
    const card = result.cards.find((item) => item.opportunity_id === fixtureCard.opportunity_id)
    expect(card).toBeDefined()
    expect(card?.official_notices).toEqual(fixtureCard.official_notices)
    // Static mode refreshes legal windows against the working calendar; the
    // deadline itself must survive the refresh unchanged.
    expect(card?.legal_windows?.[0]?.deadline_date).toBe(fixtureCard.legal_windows[0]?.deadline_date)
    expect(result.notice_suppressed_project_count).toBe(fixture.notice_suppressed_project_count)
    expect(result.notice_suppressed_projects).toEqual(fixture.notice_suppressed_projects)
    expect(result.award_ledger ?? []).toHaveLength(fixture.award_ledger.length)
  })

  it('verified opportunity pool surfaces notices and suppressed projects', async () => {
    const pool = await getVerifiedOpportunityPool()

    const card = pool.cards.find((item) => item.opportunity_id === fixtureCard.opportunity_id)
    expect(card).toBeDefined()
    expect(card?.official_notices).toEqual(fixtureCard.official_notices)
    expect(pool.notice_suppressed_project_count).toBe(fixture.notice_suppressed_project_count)
    expect(pool.notice_suppressed_projects).toEqual(fixture.notice_suppressed_projects)
    expect(pool.awarded_project_count).toBe(fixture.awarded_project_count)
  })

  it('API service forwards pool pagination params to the today endpoint', async () => {
    const urls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        urls.push(String(input))
        return { ok: true, status: 200, json: async () => structuredClone(fixture) } as Response
      }),
    )
    const service = new ApiTodayActionsService('http://api.test')
    await service.getTodayActions({
      hydrateFollowups: false,
      pool: { limit: 2, offset: 0, markets: ['BJ'], q: 'ct', window: 'OPEN' },
    })
    expect(urls).toHaveLength(1)
    const url = urls[0] ?? ''
    expect(url).toContain('/today?')
    expect(url).toContain('include_pool=1')
    expect(url).toContain('limit=2')
    expect(url).toContain('offset=0')
    expect(url).toContain('markets=BJ')
    expect(url).toContain('window=OPEN')
  })

  it('static snapshot service applies pool params locally with pool_total', async () => {
    const service = new StaticSnapshotTodayActionsService('http://static.test/today-actions.public.json')
    const result = await service.getTodayActions({ pool: { markets: ['BJ'], limit: 10, offset: 0 } })
    expect(result.pool_total).toBe(1)
    expect(result.opportunity_pool).toHaveLength(1)
    expect(result.opportunity_pool?.[0]?.opportunity_id).toBe(fixtureCard.opportunity_id)
  })

  it('verified pool applies pool params and reports pool_total', async () => {
    const pool = await getVerifiedOpportunityPool({ markets: ['HL'], limit: 10, offset: 0 })
    expect(pool.pool_total).toBe(1)
    expect(pool.cards).toHaveLength(1)
    expect(pool.cards[0]?.opportunity_id).toBe(fixture.opportunity_pool[1]?.opportunity_id)
  })
})
