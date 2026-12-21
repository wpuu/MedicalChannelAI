import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../apiConfig', () => ({
  isApiMode: true,
  apiBaseUrl: 'http://api.test',
}))

import { flushProductEvents, trackProductEvent } from '../productEvents'

interface CapturedCall {
  url: string
  body: string
}

const calls: CapturedCall[] = []

beforeEach(async () => {
  calls.length = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: { body?: unknown }) => {
      calls.push({ url: String(input), body: String(init?.body ?? '') })
      return { ok: true, status: 200, json: async () => ({}) } as Response
    }),
  )
  await flushProductEvents()
  calls.length = 0
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('productEvents client', () => {
  it('batches queued events into one POST after the debounce window', async () => {
    vi.useFakeTimers()
    trackProductEvent({ name: 'today_viewed' })
    trackProductEvent({
      name: 'opportunity_viewed',
      opportunity_id: 'ccgp_bj_123',
      properties: { market_code: 'BJ', has_official_notice: true },
    })
    expect(calls).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(600)

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('http://api.test/events')
    const payload = JSON.parse(calls[0]?.body ?? '{}') as {
      events: Array<{ name: string; opportunity_id: string | null; properties: Record<string, unknown> }>
    }
    expect(payload.events.map((event) => event.name)).toEqual(['today_viewed', 'opportunity_viewed'])
    expect(payload.events[1]?.opportunity_id).toBe('ccgp_bj_123')
    expect(payload.events[1]?.properties).toEqual({ market_code: 'BJ', has_official_notice: true })
  })

  it('strips non-allowlisted properties and drops unknown event names', async () => {
    trackProductEvent({
      name: 'followup_updated',
      opportunity_id: 'ccgp_tj_9',
      properties: {
        status: 'CONTACTED',
        note: 'free-form text must never leave the client',
      } as never,
    })
    trackProductEvent({ name: 'bogus_event', properties: {} } as never)

    await flushProductEvents()

    expect(calls).toHaveLength(1)
    const payload = JSON.parse(calls[0]?.body ?? '{}') as {
      events: Array<{ name: string; properties: Record<string, unknown> }>
    }
    expect(payload.events).toHaveLength(1)
    expect(payload.events[0]?.name).toBe('followup_updated')
    expect(payload.events[0]?.properties).toEqual({ status: 'CONTACTED' })
  })

  it('swallows transport failures instead of surfacing them to the UI', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network down')
      }),
    )
    trackProductEvent({ name: 'today_viewed' })
    await expect(flushProductEvents()).resolves.toBeUndefined()
  })
})
