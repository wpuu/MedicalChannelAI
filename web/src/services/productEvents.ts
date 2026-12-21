import { apiBaseUrl, isApiMode } from './apiConfig'

/**
 * First-party product analytics beacons (pilot validation, audit P0-4).
 *
 * Privacy/shape contract (mirrored and enforced server-side in
 * api/_privateCore.js productEventRoute; pinned by
 * web/pipeline/tests/test_product_events_contract.py):
 * - event names come from a fixed allowlist;
 * - properties only carry allowlisted primitive keys — never free text,
 *   card bodies, customer names, or notes;
 * - events are batched and failures are dropped silently: analytics must
 *   never break or delay the user-facing flow.
 */

export const PRODUCT_EVENT_NAMES = [
  'today_viewed',
  'opportunity_viewed',
  'followup_updated',
  'feedback_submitted',
  'client_error',
] as const

export type ProductEventName = (typeof PRODUCT_EVENT_NAMES)[number]

export type ProductEventValue = string | number | boolean | null

export interface ProductEventInput {
  name: ProductEventName
  opportunity_id?: string | null
  properties?: Record<string, ProductEventValue>
}

interface QueuedProductEvent {
  name: ProductEventName
  opportunity_id: string | null
  properties: Record<string, ProductEventValue>
}

const PRODUCT_EVENT_NAME_SET = new Set<string>(PRODUCT_EVENT_NAMES)
const PRODUCT_EVENT_PROPERTY_KEYS = new Set([
  'status',
  'value',
  'market_code',
  'source',
  'has_legal_window',
  'has_official_notice',
  'error_name',
  'error_message',
  'path',
  'build',
])
// Mirrors api/_privateCore.js PRODUCT_EVENT_PROPERTY_LIMITS.
const PRODUCT_EVENT_PROPERTY_LIMITS: Record<string, number> = {
  error_message: 200,
  path: 128,
  error_name: 64,
  build: 40,
}
const MAX_PRODUCT_EVENT_BATCH = 20
const MAX_PRODUCT_EVENT_QUEUE = 100
const PRODUCT_EVENT_FLUSH_DELAY_MS = 600

const queue: QueuedProductEvent[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null
let pagehideRegistered = false

function sanitizeProductEvent(input: ProductEventInput): QueuedProductEvent | null {
  if (!PRODUCT_EVENT_NAME_SET.has(input.name)) return null
  const properties: Record<string, ProductEventValue> = {}
  for (const [key, value] of Object.entries(input.properties ?? {})) {
    if (!PRODUCT_EVENT_PROPERTY_KEYS.has(key)) continue
    if (value === null || typeof value === 'boolean') properties[key] = value
    else if (typeof value === 'string' && value.length <= (PRODUCT_EVENT_PROPERTY_LIMITS[key] ?? 64)) properties[key] = value
    else if (typeof value === 'number' && Number.isFinite(value)) properties[key] = value
  }
  return {
    name: input.name,
    opportunity_id: input.opportunity_id ?? null,
    properties,
  }
}

function scheduleFlush(): void {
  if (flushTimer !== null) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    void flushProductEvents()
  }, PRODUCT_EVENT_FLUSH_DELAY_MS)
}

function registerPagehideFlush(): void {
  if (pagehideRegistered || typeof window === 'undefined') return
  pagehideRegistered = true
  window.addEventListener('pagehide', () => {
    void flushProductEvents()
  })
}

export function trackProductEvent(input: ProductEventInput): void {
  if (!isApiMode) return
  const event = sanitizeProductEvent(input)
  if (!event) return
  queue.push(event)
  if (queue.length > MAX_PRODUCT_EVENT_QUEUE) {
    queue.splice(0, queue.length - MAX_PRODUCT_EVENT_QUEUE)
  }
  registerPagehideFlush()
  scheduleFlush()
}

export async function flushProductEvents(): Promise<void> {
  if (!isApiMode || queue.length === 0) return
  const batch = queue.splice(0, MAX_PRODUCT_EVENT_BATCH)
  const payload = JSON.stringify({ events: batch })
  try {
    if (typeof navigator !== 'undefined' && 'sendBeacon' in navigator) {
      const sent = navigator.sendBeacon(
        `${apiBaseUrl}/events`,
        new Blob([payload], { type: 'application/json' }),
      )
      if (sent) return
    }
    await fetch(`${apiBaseUrl}/events`, {
      method: 'POST',
      credentials: 'include',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    })
  } catch {
    // Analytics are best-effort by design; a dropped batch never surfaces.
  }
}
