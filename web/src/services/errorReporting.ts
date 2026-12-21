import { APP_BUILD_COMMIT } from '@/config/appVersion'
import { trackProductEvent } from './productEvents'

/**
 * Desensitized client error beacons (optimization audit P0-4, second half).
 *
 * Only the error name, a sanitized message, the route path and the build
 * commit are reported — never stack traces, query strings, card/customer
 * data, or free-form notes. Identical signatures are deduplicated within a
 * 60-second window so a crash loop cannot flood the events table, and
 * reporting rides the same silent best-effort queue as product events.
 */

const DEDUPE_WINDOW_MS = 60_000
const MAX_MESSAGE_LENGTH = 200
const MAX_PATH_LENGTH = 128
const lastReportedBySignature = new Map<string, number>()
let registered = false

export function sanitizeErrorMessage(raw: string): string {
  const withoutUrls = raw.replace(/https?:\/\/\S+/g, '[url]')
  const withoutIds = withoutUrls.replace(/[A-Za-z0-9_-]{24,}/g, '[id]')
  return withoutIds.replace(/\s+/g, ' ').trim().slice(0, MAX_MESSAGE_LENGTH)
}

function describeError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    return { name: error.name || 'Error', message: sanitizeErrorMessage(error.message) }
  }
  if (typeof error === 'string') {
    return { name: 'NonErrorString', message: sanitizeErrorMessage(error) }
  }
  return { name: 'UnknownError', message: sanitizeErrorMessage(String(error)) }
}

function currentPath(): string {
  if (typeof window === 'undefined') return ''
  return sanitizeErrorMessage(window.location.pathname).slice(0, MAX_PATH_LENGTH)
}

export function reportClientError(error: unknown, source: string): void {
  const { name, message } = describeError(error)
  const path = currentPath()
  const signature = `${name}:${message}:${path}`
  const now = Date.now()
  const last = lastReportedBySignature.get(signature)
  if (last !== undefined && now - last < DEDUPE_WINDOW_MS) return
  lastReportedBySignature.set(signature, now)
  trackProductEvent({
    name: 'client_error',
    properties: {
      error_name: name.slice(0, 64),
      error_message: message,
      path,
      source: source.slice(0, 64),
      build: APP_BUILD_COMMIT,
    },
  })
}

export function registerClientErrorReporting(): void {
  if (registered || typeof window === 'undefined') return
  registered = true
  window.addEventListener('error', (event) => {
    reportClientError(event.error ?? event.message, 'window-error')
  })
  window.addEventListener('unhandledrejection', (event) => {
    reportClientError(event.reason, 'unhandled-rejection')
  })
}
