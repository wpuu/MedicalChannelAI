import { describe, expect, it } from 'vitest'
// @ts-expect-error plain .mjs server module without type declarations
import {
  isWorkingDay as serverIsWorkingDay,
  normalizeWorkingCalendar as serverNormalize,
  refreshLegalWindows as serverRefresh,
  workingDaysRemaining as serverRemaining,
} from '../../api/_legalWindows.js'
import {
  isWorkingDay as clientIsWorkingDay,
  normalizeWorkingCalendar as clientNormalize,
  refreshLegalWindows as clientRefresh,
  workingDaysRemaining as clientRemaining,
} from '../../src/utils/legalWindows'

/**
 * Parity guard: frontend legalWindows.ts is the browser twin of
 * api/_legalWindows.js. Deadline estimates shown in the UI must match the
 * ones the API refresher computes, or the same card could show different
 * remaining days depending on the serving path.
 */

const calendars: Array<{ label: string; value: unknown }> = [
  { label: 'empty', value: { holidays: [], adjusted_workdays: [] } },
  { label: 'national-day week', value: { holidays: ['2026-10-01', '2026-10-02'], adjusted_workdays: ['2026-10-03'] } },
  { label: 'null', value: null },
  { label: 'undefined-ish', value: undefined },
]

const spans: Array<[string, string]> = [
  ['2026-09-28', '2026-10-02'],
  ['2026-10-02', '2026-10-05'],
  ['2026-09-28', '2026-09-28'],
  ['2026-10-05', '2026-09-28'],
  ['2026-09-28', '2026-13-01'],
  ['2026-02-30', '2026-10-02'],
]

const MONDAY_10AM_SHANGHAI = Date.UTC(2026, 8, 28, 2, 0, 0)

describe('legalWindows client/server parity', () => {
  for (const { label, value } of calendars) {
    it(`workingDaysRemaining agrees (${label})`, () => {
      for (const [today, deadline] of spans) {
        expect(clientRemaining(today, deadline, value as never)).toBe(
          serverRemaining(today, deadline, value as never),
        )
      }
    })

    it(`isWorkingDay agrees (${label})`, () => {
      const clientCal = clientNormalize(value as never)
      const serverCal = serverNormalize(value as never)
      for (const day of ['2026-09-26', '2026-09-28', '2026-10-01', '2026-10-03', '2026-10-05']) {
        expect(clientIsWorkingDay(day, clientCal)).toBe(serverIsWorkingDay(day, serverCal))
      }
    })
  }

  it('refreshLegalWindows agrees on remaining days and status', () => {
    const windows = [
      { code: 'DOCUMENT_CHALLENGE', deadline_date: '2026-10-02', remaining_working_days: 99, status: 'CLOSED' },
      { code: 'RESULT_CHALLENGE', deadline_date: '2026-09-26', remaining_working_days: 99, status: 'OPEN' },
      { code: 'DOCUMENT_CHALLENGE', deadline_date: '2026-13-01', remaining_working_days: 7, status: 'OPEN' },
    ]
    const cal = { holidays: ['2026-09-29'], adjusted_workdays: ['2026-10-03'] }
    const client = clientRefresh(windows as never, MONDAY_10AM_SHANGHAI, cal as never)
    const server = serverRefresh(windows as never, MONDAY_10AM_SHANGHAI, cal as never)
    expect(client).toEqual(server)
  })
})
