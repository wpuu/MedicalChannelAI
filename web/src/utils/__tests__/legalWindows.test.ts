import { describe, expect, it } from 'vitest'
import type { LegalWindow, WorkingCalendar } from '@/types'
import {
  isWorkingDay,
  legalWindowSummary,
  normalizeWorkingCalendar,
  primaryLegalWindow,
  refreshLegalWindows,
  workingDaysRemaining,
} from '../legalWindows'

/**
 * Statutory challenge-window arithmetic （财政部令第94号， 7 working days).
 * These dates are estimates, but wrong working-day math misleads bidders
 * about real deadlines — so the calendar edges are pinned here. Weekday
 * anchors (verified): 2026-09-26 Sat, 2026-09-28 Mon, 2026-10-01 Thu,
 * 2026-10-02 Fri, 2026-10-03 Sat, 2026-10-05 Mon.
 */

function calendar(overrides: Partial<WorkingCalendar> = {}): WorkingCalendar {
  return {
    schema_version: '0.1',
    code: 'CN_STATE_COUNCIL_2025_2026',
    coverage_from: '2025-01-01',
    coverage_to: '2026-12-31',
    holidays: [],
    adjusted_workdays: [],
    ...overrides,
  }
}

function window(overrides: Partial<LegalWindow> = {}): LegalWindow {
  return {
    code: 'DOCUMENT_CHALLENGE',
    anchor_kind: 'DOCUMENT_ACQUISITION_END',
    anchor_date: '2026-09-18',
    deadline_date: '2026-10-02',
    remaining_working_days: 5,
    status: 'OPEN',
    ...overrides,
  }
}

// Monday 2026-09-28, 10:00 in Asia/Shanghai.
const MONDAY_10AM_SHANGHAI = Date.UTC(2026, 8, 28, 2, 0, 0)

describe('normalizeWorkingCalendar', () => {
  it('tolerates null/undefined calendars', () => {
    expect(normalizeWorkingCalendar(null).holidays.size).toBe(0)
    expect(normalizeWorkingCalendar(undefined).adjustedWorkdays.size).toBe(0)
  })

  it('collects holidays and adjusted workdays', () => {
    const normalized = normalizeWorkingCalendar(
      calendar({ holidays: ['2026-10-01'], adjusted_workdays: ['2026-10-03'] }),
    )
    expect(normalized.holidays.has('2026-10-01')).toBe(true)
    expect(normalized.adjustedWorkdays.has('2026-10-03')).toBe(true)
  })
})

describe('isWorkingDay', () => {
  const empty = normalizeWorkingCalendar(calendar())

  it('treats Mon–Fri as workdays and weekends as rest', () => {
    expect(isWorkingDay('2026-09-28', empty)).toBe(true) // Monday
    expect(isWorkingDay('2026-09-26', empty)).toBe(false) // Saturday
    expect(isWorkingDay('2026-09-27', empty)).toBe(false) // Sunday
  })

  it('holidays win over weekdays, adjusted workdays win over weekends', () => {
    const custom = normalizeWorkingCalendar(
      calendar({ holidays: ['2026-09-28'], adjusted_workdays: ['2026-09-26'] }),
    )
    expect(isWorkingDay('2026-09-28', custom)).toBe(false)
    expect(isWorkingDay('2026-09-26', custom)).toBe(true)
  })

  it('rejects malformed date keys', () => {
    expect(isWorkingDay('2026-13-01', empty)).toBe(false)
    expect(isWorkingDay('not-a-date', empty)).toBe(false)
  })
})

describe('workingDaysRemaining', () => {
  it('counts inclusive working days Mon→Fri as 5', () => {
    expect(workingDaysRemaining('2026-09-28', '2026-10-02', calendar())).toBe(5)
  })

  it('skips the weekend inside the span', () => {
    expect(workingDaysRemaining('2026-10-02', '2026-10-05', calendar())).toBe(2)
  })

  it('subtracts holidays inside the span', () => {
    const cal = calendar({ holidays: ['2026-09-29', '2026-09-30'] })
    expect(workingDaysRemaining('2026-09-28', '2026-10-02', cal)).toBe(3)
  })

  it('counts an adjusted Saturday workday inside the span', () => {
    const cal = calendar({ adjusted_workdays: ['2026-10-03'] })
    expect(workingDaysRemaining('2026-10-02', '2026-10-05', cal)).toBe(3)
  })

  it('returns 0 for passed deadlines and invalid keys', () => {
    expect(workingDaysRemaining('2026-10-02', '2026-09-28', calendar())).toBe(0)
    expect(workingDaysRemaining('2026-09-28', '2026-13-01', calendar())).toBe(0)
    expect(workingDaysRemaining('2026-09-28', '2026-02-30', calendar())).toBe(0)
    expect(workingDaysRemaining('bad', '2026-10-02', calendar())).toBe(0)
  })

  it('counts today itself when today is the deadline working day', () => {
    expect(workingDaysRemaining('2026-09-28', '2026-09-28', calendar())).toBe(1)
  })
})

describe('refreshLegalWindows', () => {
  it('recomputes remaining days and OPEN status against the Shanghai today', () => {
    const refreshed = refreshLegalWindows([window()], MONDAY_10AM_SHANGHAI, calendar())
    expect(refreshed?.[0]?.remaining_working_days).toBe(5)
    expect(refreshed?.[0]?.status).toBe('OPEN')
    // Anchor/deadline dates are never rewritten by the refresher.
    expect(refreshed?.[0]?.deadline_date).toBe('2026-10-02')
  })

  it('marks past deadlines CLOSED with zero remaining', () => {
    const refreshed = refreshLegalWindows(
      [window({ deadline_date: '2026-09-26' })],
      MONDAY_10AM_SHANGHAI,
      calendar(),
    )
    expect(refreshed?.[0]?.remaining_working_days).toBe(0)
    expect(refreshed?.[0]?.status).toBe('CLOSED')
  })

  it('leaves windows with invalid deadlines untouched', () => {
    const broken = window({ deadline_date: '2026-13-01', remaining_working_days: 7 })
    const refreshed = refreshLegalWindows([broken], MONDAY_10AM_SHANGHAI, calendar())
    expect(refreshed?.[0]).toEqual(broken)
  })

  it('passes null/undefined windows through as null', () => {
    expect(refreshLegalWindows(null, MONDAY_10AM_SHANGHAI, calendar())).toBeNull()
    expect(refreshLegalWindows(undefined, MONDAY_10AM_SHANGHAI, calendar())).toBeNull()
  })
})

describe('primaryLegalWindow / legalWindowSummary', () => {
  it('prefers the first OPEN window, else falls back to the first', () => {
    const closed = window({ status: 'CLOSED', remaining_working_days: 0 })
    const open = window({ code: 'RESULT_CHALLENGE' })
    expect(primaryLegalWindow({ legal_windows: [closed, open] })?.code).toBe('RESULT_CHALLENGE')
    expect(primaryLegalWindow({ legal_windows: [closed] })?.code).toBe('DOCUMENT_CHALLENGE')
    expect(primaryLegalWindow({ legal_windows: null })).toBeNull()
    expect(primaryLegalWindow({ legal_windows: [] })).toBeNull()
  })

  it('renders the three headline branches', () => {
    const open = legalWindowSummary({ legal_windows: [window({ remaining_working_days: 5 })] })
    expect(open?.headline).toContain('还剩 5 个工作日')
    expect(open?.deadlineText).toBe('10月2日')
    expect(open?.estimateOnly).toBe(false)

    const lastDay = legalWindowSummary({ legal_windows: [window({ remaining_working_days: 1 })] })
    expect(lastDay?.headline).toContain('今天是最后一个工作日')

    const closed = legalWindowSummary({
      legal_windows: [window({ status: 'CLOSED', remaining_working_days: 0 })],
    })
    expect(closed?.headline).toContain('已过（推算截止 10月2日）')
  })

  it('flags estimates outside official calendar coverage', () => {
    const summary = legalWindowSummary({ legal_windows: [window({ calendar: 'OUT_OF_COVERAGE' })] })
    expect(summary?.estimateOnly).toBe(true)
  })

  it('returns null when the card has no windows', () => {
    expect(legalWindowSummary({ legal_windows: null })).toBeNull()
  })
})
