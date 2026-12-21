import { afterEach, describe, expect, it, vi } from 'vitest'

const tracked: Array<{ name: string; properties?: Record<string, unknown> }> = []

vi.mock('../productEvents', () => ({
  trackProductEvent: (input: { name: string; properties?: Record<string, unknown> }) => {
    tracked.push(input)
  },
}))

import { reportClientError, sanitizeErrorMessage } from '../errorReporting'

afterEach(() => {
  tracked.length = 0
  vi.useRealTimers()
})

describe('sanitizeErrorMessage', () => {
  it('strips URLs and long identifier tokens', () => {
    const raw =
      'GET https://ccgp.gov.cn/cggg/zygg/gzgg/202609/t20260929_27414992.htm failed for ccgp_bj_35316a4c1a7e4788ab12cd34ef56aa78 after 3 retries'
    const cleaned = sanitizeErrorMessage(raw)
    expect(cleaned).not.toContain('ccgp.gov.cn')
    expect(cleaned).not.toContain('ccgp_bj_')
    expect(cleaned).toContain('[url]')
    expect(cleaned).toContain('[id]')
  })

  it('collapses whitespace and truncates to 200 chars', () => {
    const cleaned = sanitizeErrorMessage(`boom\n\n  ${'x '.repeat(200)}`)
    expect(cleaned).not.toContain('\n')
    expect(cleaned.length).toBeLessThanOrEqual(200)
  })
})

describe('reportClientError', () => {
  it('reports name/message/build without stack traces', () => {
    reportClientError(new TypeError('Cannot read properties of undefined (reading "market_code")'), 'window-error')
    expect(tracked).toHaveLength(1)
    expect(tracked[0]?.name).toBe('client_error')
    expect(tracked[0]?.properties?.error_name).toBe('TypeError')
    expect(tracked[0]?.properties?.error_message).toContain('market_code')
    expect(typeof tracked[0]?.properties?.build).toBe('string')
    expect(tracked[0]?.properties?.source).toBe('window-error')
  })

  it('deduplicates identical signatures within the 60s window', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-29T12:00:00+08:00'))
    reportClientError(new Error('dedupe probe failure alpha'), 'window-error')
    reportClientError(new Error('dedupe probe failure alpha'), 'window-error')
    expect(tracked).toHaveLength(1)

    vi.setSystemTime(new Date('2026-09-29T12:01:01+08:00'))
    reportClientError(new Error('dedupe probe failure alpha'), 'window-error')
    expect(tracked).toHaveLength(2)
  })
})
