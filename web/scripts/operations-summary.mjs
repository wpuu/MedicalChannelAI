#!/usr/bin/env node
/**
 * Operations summary for pilot validation (optimization audit P0-4).
 *
 * Reads aggregate-only views over private_product_events (event volumes,
 * distinct active users, a today→view→followup→feedback funnel, viewed-card
 * legal-window/notice coverage, and top client errors) plus the bundled
 * public snapshot freshness, and prints one JSON document. No per-user or
 * per-opportunity rows are ever selected: every query aggregates in SQL.
 *
 * Usage:
 *   DATABASE_URL=postgres://... npm run ops:summary [-- --days=28] [-- --out=summary.json]
 *   DATABASE_URL=postgres://... node scripts/operations-summary.mjs --snapshot=path/to/snapshot.json
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [key, value] = arg.replace(/^--/, '').split('=')
    return [key, value ?? 'true']
  }),
)
const windowDays = Number.parseInt(args.days ?? '28', 10)
const days = Number.isFinite(windowDays) && windowDays > 0 ? windowDays : 28
const snapshotPath = args.snapshot
  ? resolve(args.snapshot)
  : resolve(scriptDir, '..', 'public', 'data', 'today-actions.public.json')

const databaseUrl = (process.env.DATABASE_URL || process.env.POSTGRES_URL || '').trim()
if (!databaseUrl) {
  console.error(
    'DATABASE_URL_OR_POSTGRES_URL_REQUIRED: set the pilot Neon connection string to run the operations summary',
  )
  process.exit(2)
}

function snapshotSummary() {
  try {
    const data = JSON.parse(readFileSync(snapshotPath, 'utf8'))
    const pool = Array.isArray(data.opportunity_pool) ? data.opportunity_pool : []
    const markets = {}
    for (const card of pool) {
      const code = card?.facts?.market_code ?? 'UNKNOWN'
      markets[code] = (markets[code] ?? 0) + 1
    }
    return {
      snapshot_as_of: data.snapshot_as_of ?? null,
      opportunity_pool_count: pool.length,
      awarded_project_count: data.awarded_project_count ?? 0,
      award_ledger_count: Array.isArray(data.award_ledger) ? data.award_ledger.length : 0,
      notice_suppressed_project_count: data.notice_suppressed_project_count ?? 0,
      markets,
    }
  } catch (error) {
    return { error: `SNAPSHOT_UNREADABLE:${snapshotPath}:${error instanceof Error ? error.message : 'UNKNOWN'}` }
  }
}

const sql = postgres(databaseUrl, { ssl: 'require', max: 1 })
try {
  const byEvent = await sql`
    SELECT event_name,
           count(*)::int AS event_count,
           count(DISTINCT user_id)::int AS distinct_users
    FROM private_product_events
    WHERE created_at > now() - (${days} * interval '1 day')
    GROUP BY event_name
    ORDER BY event_name
  `
  const byDay = await sql`
    SELECT (created_at AT TIME ZONE 'Asia/Shanghai')::date AS day,
           event_name,
           count(*)::int AS event_count
    FROM private_product_events
    WHERE created_at > now() - (14 * interval '1 day')
    GROUP BY 1, 2
    ORDER BY 1, 2
  `
  const viewedBreakdown = await sql`
    SELECT coalesce(properties->>'has_legal_window', 'unknown') AS has_legal_window,
           coalesce(properties->>'has_official_notice', 'unknown') AS has_official_notice,
           count(*)::int AS view_count
    FROM private_product_events
    WHERE event_name = 'opportunity_viewed'
      AND created_at > now() - (${days} * interval '1 day')
    GROUP BY 1, 2
    ORDER BY view_count DESC
  `
  const topErrors = await sql`
    SELECT coalesce(properties->>'error_name', 'unknown') AS error_name,
           coalesce(properties->>'path', 'unknown') AS path,
           coalesce(properties->>'build', 'unknown') AS build,
           count(*)::int AS error_count
    FROM private_product_events
    WHERE event_name = 'client_error'
      AND created_at > now() - (${days} * interval '1 day')
    GROUP BY 1, 2, 3
    ORDER BY error_count DESC
    LIMIT 10
  `

  const usersByEvent = Object.fromEntries(byEvent.map((row) => [row.event_name, row.distinct_users]))
  const todayUsers = usersByEvent.today_viewed ?? 0
  const funnel = {
    today_viewed_users: todayUsers,
    opportunity_viewed_users: usersByEvent.opportunity_viewed ?? 0,
    followup_updated_users: usersByEvent.followup_updated ?? 0,
    feedback_submitted_users: usersByEvent.feedback_submitted ?? 0,
  }
  funnel.view_rate = todayUsers > 0 ? funnel.opportunity_viewed_users / todayUsers : null
  funnel.action_rate = todayUsers > 0 ? (funnel.followup_updated_users + funnel.feedback_submitted_users) / todayUsers : null

  const summary = {
    generated_at: new Date().toISOString(),
    window_days: days,
    snapshot: snapshotSummary(),
    events: {
      by_event: byEvent,
      by_day_last_14d: byDay,
      funnel_distinct_users: funnel,
      opportunity_viewed_breakdown: viewedBreakdown,
      top_client_errors: topErrors,
    },
  }
  const rendered = JSON.stringify(summary, null, 2)
  if (args.out) writeFileSync(resolve(args.out), `${rendered}\n`)
  console.log(rendered)
} finally {
  await sql.end()
}
