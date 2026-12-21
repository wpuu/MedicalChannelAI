import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error plain .mjs module without type declarations
import { buildMarkdownSummary, summarizeSnapshotFile } from '../operations-summary.mjs'

const sampleSummary = {
  generated_at: '2026-10-05T01:00:00.000Z',
  window_days: 28,
  snapshot: {
    snapshot_as_of: '2026-10-02T14:19:15.713282+08:00',
    opportunity_pool_count: 440,
    awarded_project_count: 4,
    award_ledger_count: 26,
    notice_suppressed_project_count: 17,
    markets: { BJ: 103, TJ: 11 },
  },
  events: {
    by_event: [
      { event_name: 'today_viewed', event_count: 120, distinct_users: 8 },
      { event_name: 'opportunity_viewed', event_count: 45, distinct_users: 4 },
      { event_name: 'followup_updated', event_count: 12, distinct_users: 3 },
    ],
    by_day_last_14d: [],
    funnel_distinct_users: {
      today_viewed_users: 8,
      opportunity_viewed_users: 4,
      followup_updated_users: 3,
      feedback_submitted_users: 1,
      view_rate: 0.5,
      action_rate: 0.5,
    },
    opportunity_viewed_breakdown: [
      { has_legal_window: 'true', has_official_notice: 'false', view_count: 30 },
    ],
    top_client_errors: [
      { error_name: 'TypeError', path: '/opportunity/[id]', build: 'abc1234', error_count: 3 },
    ],
  },
}

describe('buildMarkdownSummary', () => {
  it('renders freshness, funnel conversions and top errors', () => {
    const markdown = buildMarkdownSummary(sampleSummary)
    expect(markdown).toContain('# MedicalChannelAI 运营摘要')
    expect(markdown).toContain('2026-10-02T14:19:15')
    expect(markdown).toContain('商机池：440 条')
    expect(markdown).toContain('BJ 103')
    expect(markdown).toContain('| 打开今日页 today_viewed | 8 | — |')
    expect(markdown).toContain('查看商机详情 opportunity_viewed | 4 | 50%')
    expect(markdown).toContain('TypeError')
    expect(markdown).toContain('/opportunity/[id]')
  })

  it('states explicitly when there were no client errors', () => {
    const quiet = structuredClone(sampleSummary)
    quiet.events.top_client_errors = []
    const markdown = buildMarkdownSummary(quiet)
    expect(markdown).toContain('本窗口无客户端错误上报')
  })
})

describe('summarizeSnapshotFile', () => {
  it('counts pool size and per-market distribution', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ops-summary-'))
    const file = join(dir, 'snapshot.json')
    writeFileSync(
      file,
      JSON.stringify({
        snapshot_as_of: '2026-10-02T00:00:00+08:00',
        awarded_project_count: 2,
        award_ledger: [{}, {}],
        notice_suppressed_project_count: 1,
        opportunity_pool: [
          { facts: { market_code: 'BJ' } },
          { facts: { market_code: 'BJ' } },
          { facts: { market_code: 'TJ' } },
          { facts: {} },
        ],
      }),
    )
    const summary = summarizeSnapshotFile(file)
    expect(summary.snapshot_as_of).toBe('2026-10-02T00:00:00+08:00')
    expect(summary.opportunity_pool_count).toBe(4)
    expect(summary.markets).toEqual({ BJ: 2, TJ: 1, UNKNOWN: 1 })
    expect(summary.award_ledger_count).toBe(2)
  })

  it('reports unreadable snapshots instead of throwing', () => {
    const summary = summarizeSnapshotFile(join(tmpdir(), 'definitely-missing-snapshot.json'))
    expect(summary.error).toContain('SNAPSHOT_UNREADABLE')
  })
})
