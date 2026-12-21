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
 *
 * The CLI entry point is guarded so tests can import the pure builders
 * (summarizeSnapshotFile / buildMarkdownSummary) without touching the DB.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import postgres from 'postgres'

export function summarizeSnapshotFile(snapshotPath) {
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

function cell(value) {
  return String(value ?? '').replaceAll('|', '/').replace(/\s+/g, ' ').trim()
}

function percent(value) {
  return value === null || value === undefined ? '—' : `${Math.round(value * 100)}%`
}

export function buildMarkdownSummary(summary) {
  const lines = []
  const snap = summary.snapshot ?? {}
  const events = summary.events ?? {}
  const funnel = events.funnel_distinct_users ?? {}
  lines.push('# MedicalChannelAI 运营摘要')
  lines.push('')
  lines.push(`- 生成时间：${summary.generated_at}`)
  lines.push(`- 聚合窗口：近 ${summary.window_days} 天（distinct 用户口径，只聚合不落明细）`)
  lines.push(`- 快照生成时间：${snap.snapshot_as_of ?? '不可读'}`)
  lines.push(`- 商机池：${snap.opportunity_pool_count ?? '?'} 条`)
  const marketText = Object.entries(snap.markets ?? {})
    .map(([code, count]) => `${code} ${count}`)
    .join(' · ')
  lines.push(`- 市场分布：${marketText || '—'}`)
  lines.push(
    `- 中标台账：${snap.award_ledger_count ?? '?'} 条；已退役中标项目：${snap.awarded_project_count ?? '?'}；官方通知压制项目：${snap.notice_suppressed_project_count ?? '?'}`,
  )
  if (snap.error) lines.push(`- 快照读取异常：${cell(snap.error)}`)
  lines.push('')
  lines.push('## 漏斗（distinct 用户）')
  lines.push('')
  lines.push('| 阶段 | 用户数 | 转化 |')
  lines.push('| --- | ---: | ---: |')
  lines.push(`| 打开今日页 today_viewed | ${funnel.today_viewed_users ?? 0} | — |`)
  lines.push(`| 查看商机详情 opportunity_viewed | ${funnel.opportunity_viewed_users ?? 0} | ${percent(funnel.view_rate)} |`)
  lines.push(
    `| 跟进/反馈动作 followup_updated + feedback_submitted | ${(funnel.followup_updated_users ?? 0) + (funnel.feedback_submitted_users ?? 0)} | ${percent(funnel.action_rate)} |`,
  )
  lines.push('')
  lines.push('## 事件量（窗口内）')
  lines.push('')
  lines.push('| 事件 | 次数 | 用户数 |')
  lines.push('| --- | ---: | ---: |')
  for (const row of events.by_event ?? []) {
    lines.push(`| ${cell(row.event_name)} | ${row.event_count} | ${row.distinct_users} |`)
  }
  lines.push('')
  lines.push('## 已查看卡的法定窗口 / 官方通知覆盖')
  lines.push('')
  for (const row of events.opportunity_viewed_breakdown ?? []) {
    lines.push(`- 有法定窗口=${cell(row.has_legal_window)}，有官方通知=${cell(row.has_official_notice)}：${row.view_count} 次`)
  }
  if (!(events.opportunity_viewed_breakdown ?? []).length) lines.push('- 本窗口暂无详情查看记录。')
  lines.push('')
  lines.push('## Top 客户端错误')
  lines.push('')
  const topErrors = events.top_client_errors ?? []
  if (!topErrors.length) {
    lines.push('- 本窗口无客户端错误上报。')
  } else {
    lines.push('| 错误 | 路径 | 构建 | 次数 |')
    lines.push('| --- | --- | --- | ---: |')
    for (const row of topErrors) {
      lines.push(`| ${cell(row.error_name)} | ${cell(row.path)} | ${cell(row.build)} | ${row.error_count} |`)
    }
  }
  lines.push('')
  return `${lines.join('\n')}\n`
}

async function main() {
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
    process.exitCode = 2
    return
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
      snapshot: summarizeSnapshotFile(snapshotPath),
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
    if (args.markdown) writeFileSync(resolve(args.markdown), buildMarkdownSummary(summary))
    console.log(rendered)
  } finally {
    await sql.end()
  }
}

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invokedDirectly) {
  await main()
}
