import { createHash, randomUUID } from 'node:crypto'
import { authenticatedUser, readJsonBody, sendJson } from './_auth.js'
import { ensurePrivateSchema, privateDatabaseConfigured, privateDb } from './_privateDb.js'
import {
  findVerifiedSnapshotCard,
  personalizedOpportunityPoolForUser,
} from './_pilotOpportunity.js'
import {
  ALLOWED_TODAY_LIMITS,
  setTodayLimitForUser,
} from './_todayDisplayPreference.js'
import { loadVerifiedSnapshot } from './_verifiedSnapshot.js'
import { paginatePool, parsePoolPagination } from './_poolPagination.js'

const FOLLOWUP_STATUSES = new Set([
  'NEW', 'REVIEWING', 'CONTACTED', 'RELATIONSHIP_VERIFIED', 'PREPARING',
  'BID_SUBMITTED', 'WON', 'LOST', 'NOT_FIT', 'MONITOR', 'ARCHIVED',
])
const DONE_FOR_TODAY = new Set([
  'CONTACTED', 'NOT_FIT', 'BID_SUBMITTED', 'WON', 'LOST', 'ARCHIVED',
])
const REMINDER_TERMINAL_STATUSES = new Set(['WON', 'LOST', 'NOT_FIT', 'ARCHIVED'])
const NOT_FIT_REASONS = new Set([
  'NO_PRODUCT_CAPABILITY', 'NO_MANUFACTURER_ACCESS', 'RELATIONSHIP_TOO_WEAK',
  'AMOUNT_TOO_SMALL', 'PROJECT_TOO_LATE', 'COMPETITOR_LOCKED_CUSTOMER_JUDGMENT',
  'DEPARTMENT_OUT_OF_SCOPE', 'REGION_OUT_OF_SCOPE', 'RENTAL_NOT_SUPPORTED', 'OTHER',
])
const WON_REVIEW_NOTE_PREFIX = '成交复盘（当前用户判断）：'
const WON_REVIEW_LABELS = new Set([
  '产品或参数匹配',
  '厂家/授权资源有优势',
  '医院关系或沟通推进有效',
  '价格或商务条件有优势',
  '介入时机合适',
  '投标/响应执行到位',
  '方案与客户需求匹配',
  '其他',
])
const LOST_REVIEW_NOTE_PREFIX = '未成交原因（当前用户判断）：'
const LOST_REVIEW_LABELS = new Set([
  '价格/报价竞争失败',
  '产品或参数不匹配',
  '厂家/授权资源不足',
  '医院关系不足',
  '介入时间太晚',
  '竞争对手优势明显',
  '投标/响应执行失败',
  '客户需求或项目变化',
  '主动放弃',
  '其他',
])
const FEEDBACK_VALUES = new Set([
  'ALREADY_KNOWN', 'NEW_NOT_VALUABLE', 'NEW_WORTH_FOLLOWING',
])

function firstQuery(request, key) {
  const raw = request.query?.[key]
  return Array.isArray(raw) ? raw[0] : raw
}

function routeName(request) {
  const value = firstQuery(request, 'route')
  return typeof value === 'string' ? value.trim() : ''
}

function opportunityId(request) {
  const raw = firstQuery(request, 'id')
  const value = typeof raw === 'string' ? raw.trim() : ''
  return value && value.length <= 200 ? value : null
}

function reminderId(request) {
  const raw = firstQuery(request, 'id')
  const value = typeof raw === 'string' ? raw.trim() : ''
  return /^mrem_[0-9a-f]{64}$/.test(value) ? value : null
}

function allow(request, response, methods) {
  if (methods.includes(request.method)) return true
  response.setHeader('Allow', methods.join(', '))
  sendJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
  return false
}

function shouldAppearToday(followup) {
  if (!followup) return true
  if (DONE_FOR_TODAY.has(followup.status)) return false
  if (!followup.remind_at) return true
  const remindAt = new Date(followup.remind_at).getTime()
  return Number.isNaN(remindAt) || remindAt <= Date.now()
}

async function todayPrivateState(sql, user) {
  const rows = await sql`
    SELECT
      COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'opportunity_id', followup.opportunity_id,
            'status', followup.status,
            'remind_at', followup.remind_at
          )
          ORDER BY followup.updated_at DESC, followup.id DESC
        )
        FROM (
          SELECT opportunity_id, status, remind_at, updated_at, id
          FROM private_followups
          WHERE user_id = ${user.id} AND organization_id = ${user.organization_id}
          ORDER BY updated_at DESC, id DESC
          LIMIT 5001
        ) followup
      ), '[]'::jsonb) AS followups,
      COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'opportunity_id', feedback.opportunity_id,
            'value', feedback.value
          )
          ORDER BY feedback.updated_at DESC, feedback.opportunity_id ASC
        )
        FROM (
          SELECT opportunity_id, value, updated_at
          FROM private_recommendation_feedback
          WHERE user_id = ${user.id}
          ORDER BY updated_at DESC, opportunity_id ASC
          LIMIT 5001
        ) feedback
      ), '[]'::jsonb) AS feedback,
      COALESCE((
        SELECT today_limit
        FROM private_user_ui_preferences
        WHERE user_id = ${user.id}
        LIMIT 1
      ), 5)::int AS today_limit
  `
  const row = rows[0] || {}
  const followupRows = Array.isArray(row.followups) ? row.followups : []
  const feedbackRows = Array.isArray(row.feedback) ? row.feedback : []
  if (followupRows.length > 5000) throw new Error('TODAY_FOLLOWUP_INDEX_TRUNCATED')
  if (feedbackRows.length > 5000) throw new Error('TODAY_FEEDBACK_INDEX_TRUNCATED')
  const todayLimitValue = Number(row.today_limit)
  const todayLimit = ALLOWED_TODAY_LIMITS.includes(todayLimitValue) ? todayLimitValue : 5
  return {
    followups: new Map(followupRows.map((item) => [item.opportunity_id, item])),
    feedback: new Map(feedbackRows.map((item) => [item.opportunity_id, item.value])),
    todayLimit,
  }
}

function hasActiveFollowup(followup) {
  return Boolean(
    followup &&
    ((followup.status && followup.status !== 'NEW') || followup.remind_at),
  )
}

function feedbackAttentionTier(followup, feedback) {
  if (hasActiveFollowup(followup)) return 0
  if (feedback === 'NEW_NOT_VALUABLE') return 2
  if (feedback === 'ALREADY_KNOWN') return 1
  return 0
}

function applyTodayAttention(pool, followups, feedback) {
  return pool
    .filter((card) => shouldAppearToday(followups.get(card.opportunity_id)))
    .map((card, index) => ({
      card,
      index,
      tier: feedbackAttentionTier(
        followups.get(card.opportunity_id),
        feedback.get(card.opportunity_id),
      ),
    }))
    .filter((item) => item.tier < 2)
    .sort((left, right) => left.tier - right.tier || left.index - right.index)
    .map((item) => item.card)
}

function decorateCardWithFollowup(card, followup) {
  return {
    ...card,
    followup_status: FOLLOWUP_STATUSES.has(followup?.status) ? followup.status : 'NEW',
    remind_at: followup?.remind_at ? new Date(followup.remind_at).toISOString() : null,
  }
}

function recommendationFeedbackSummary(pool, feedback) {
  const values = pool
    .map((card) => feedback.get(card.opportunity_id))
    .filter((value) => FEEDBACK_VALUES.has(value))
  const effectiveSurprises = values.filter((value) => value === 'NEW_WORTH_FOLLOWING').length
  return {
    responded: values.length,
    effective_surprises: effectiveSurprises,
    effective_surprise_rate:
      values.length > 0 ? Math.round((effectiveSurprises / values.length) * 100) : null,
  }
}

async function todayRoute(request, response, user) {
  if (!allow(request, response, ['GET', 'PUT'])) return
  const sql = privateDb()

  if (request.method === 'PUT') {
    try {
      const body = readJsonBody(request)
      const todayLimit = await setTodayLimitForUser(sql, user, body?.today_limit)
      if (todayLimit === null) return sendJson(response, 400, { error: 'TODAY_LIMIT_INVALID' })
      return sendJson(response, 200, {
        schema_version: '0.1',
        mode: 'TODAY_DISPLAY_PREFERENCE',
        today_limit: todayLimit,
        today_limit_options: ALLOWED_TODAY_LIMITS,
      })
    } catch (error) {
      console.error('pilot today preference update failed', {
        error: error instanceof Error ? error.message : 'UNKNOWN',
      })
      return sendJson(response, 500, { error: 'TODAY_PREFERENCE_UPDATE_FAILED' })
    }
  }

  try {
    const snapshot = await loadVerifiedSnapshot()
    const pool = await personalizedOpportunityPoolForUser(user, snapshot)
    const { followups, feedback, todayLimit } = await todayPrivateState(sql, user)
    const decoratedPool = pool.map((card) =>
      decorateCardWithFollowup(card, followups.get(card.opportunity_id)),
    )
    const todayPool = applyTodayAttention(decoratedPool, followups, feedback)
    const cards = todayPool.slice(0, todayLimit)
    const poolPagination = parsePoolPagination(request.query ?? {})
    if (poolPagination.error) {
      return sendJson(response, 400, { error: poolPagination.error })
    }
    const poolPage = poolPagination.active
      ? paginatePool(decoratedPool, poolPagination)
      : { page: decoratedPool, total: decoratedPool.length }
    return sendJson(response, 200, {
      schema_version: '0.1',
      mode: 'TODAY_ACTIONS',
      snapshot_as_of: snapshot.snapshot_as_of,
      input_candidate_count: Number(snapshot.input_candidate_count || pool.length),
      matched_count: pool.length,
      card_count: cards.length,
      opportunity_pool_count: pool.length,
      model_request_count: 0,
      coverage_warning: 'PARTIAL_OR_SOURCE_SPECIFIC_COVERAGE_MAY_APPLY',
      today_limit: todayLimit,
      today_limit_options: ALLOWED_TODAY_LIMITS,
      recommendation_feedback_summary: recommendationFeedbackSummary(decoratedPool, feedback),
      working_calendar: snapshot.working_calendar ?? null,
      // Official 中标/成交 results: public facts only, same payload as the anonymous snapshot.
      awarded_project_count: Number(snapshot.awarded_project_count || 0),
      // Opportunities hidden by an official 更正/终止 notice (explainable, never silent).
      notice_suppressed_project_count: Number(snapshot.notice_suppressed_project_count || 0),
      notice_suppressed_projects: Array.isArray(snapshot.notice_suppressed_projects) ? snapshot.notice_suppressed_projects : [],
      award_ledger: Array.isArray(snapshot.award_ledger) ? snapshot.award_ledger : [],
      award_price_reference: snapshot.award_price_reference ?? null,
      cards,
      opportunity_pool: poolPage.page,
      pool_total: poolPage.total,
      ...(poolPagination.active
        ? { pool_limit: poolPagination.limit, pool_offset: poolPagination.offset }
        : {}),
    })
  } catch (error) {
    console.error('pilot today request failed', { error: error instanceof Error ? error.message : 'UNKNOWN' })
    return sendJson(response, 503, { error: 'TODAY_DATA_UNAVAILABLE' })
  }
}

async function opportunityRoute(request, response, user) {
  if (!allow(request, response, ['GET'])) return
  const id = opportunityId(request)
  if (!id) return sendJson(response, 400, { error: 'OPPORTUNITY_ID_INVALID' })
  try {
    const snapshot = await loadVerifiedSnapshot()
    const pool = await personalizedOpportunityPoolForUser(user, snapshot)
    const card = pool.find((item) => item.opportunity_id === id)
    if (!card) return sendJson(response, 404, { error: 'VERIFIED_OPPORTUNITY_NOT_FOUND' })
    return sendJson(response, 200, card)
  } catch (error) {
    console.error('pilot opportunity request failed', {
      opportunity_id: id,
      error: error instanceof Error ? error.message : 'UNKNOWN',
    })
    return sendJson(response, 503, { error: 'OPPORTUNITY_DATA_UNAVAILABLE' })
  }
}

function normalizeBudget(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const number = Number(value.replace(/,/g, '').trim())
    return Number.isFinite(number) ? number : null
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of ['amount', 'amount_cny', 'budget_cny', 'value']) {
      const number = normalizeBudget(value[key])
      if (number !== null) return number
    }
  }
  return null
}

function snapshotText(value, maxLength = 1000) {
  if (typeof value !== 'string') return null
  const text = value.trim().replace(/\s+/g, ' ')
  return text ? text.slice(0, maxLength) : null
}

function snapshotStringArray(value, maxItems = 50, maxLength = 300) {
  if (!Array.isArray(value)) return []
  const result = []
  for (const item of value) {
    const text = snapshotText(item, maxLength)
    if (!text) continue
    result.push(text)
    if (result.length >= maxItems) break
  }
  return result
}

function snapshotProducts(value) {
  if (!Array.isArray(value)) return []
  const result = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const name = snapshotText(item.raw_name ?? item.product_name ?? item.name ?? item.item_name, 500)
    if (!name) continue
    result.push({
      name,
      category: snapshotText(item.category ?? item.product_category, 300),
      quantity: snapshotText(item.quantity ?? item.qty, 160),
      specification: snapshotText(item.specification ?? item.spec ?? item.model, 1000),
    })
    if (result.length >= 50) break
  }
  return result
}

function snapshotContact(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const contact = {
    name: snapshotText(value.name ?? value.contact_name, 300),
    title: snapshotText(value.title ?? value.role, 300),
    phone: snapshotText(value.phone ?? value.telephone ?? value.mobile, 200),
    email: snapshotText(value.email, 320),
  }
  return Object.values(contact).some(Boolean) ? contact : null
}

function publicSnapshotForFollowup(card) {
  const facts = card.facts || {}
  return {
    facts: {
      project_number: snapshotText(facts.project_number, 300),
      project_name: snapshotText(facts.project_name, 1000),
      buyer_name: snapshotText(facts.buyer_name, 500),
      hospital_name: snapshotText(facts.hospital_name, 500),
      department: snapshotText(facts.department, 300),
      region: snapshotText(facts.region, 300),
      lifecycle_state: snapshotText(facts.lifecycle_state, 160),
      notice_type: snapshotText(facts.notice_type, 300),
      published_at: snapshotText(facts.published_at, 80),
      registration_deadline: snapshotText(facts.registration_deadline, 80),
      registration_deadline_date: snapshotText(facts.registration_deadline_date, 40),
      bid_deadline: snapshotText(facts.bid_deadline, 80),
      expected_procurement_at: snapshotText(facts.expected_procurement_at, 80),
      budget_cny: normalizeBudget(facts.budget),
      procurement_method: snapshotText(facts.procurement_method, 300),
      product_categories: snapshotStringArray(facts.product_categories),
      product_items: snapshotProducts(facts.product_items),
      public_contact: snapshotContact(facts.public_contact),
      verification_status: snapshotText(facts.verification_status, 40),
      coverage_status: snapshotText(facts.coverage_status, 40),
    },
    evidence_source_urls: Array.isArray(card.evidence_source_urls)
      ? card.evidence_source_urls.filter((value) => typeof value === 'string' && /^https:\/\//i.test(value)).slice(0, 50)
      : [],
  }
}

function cleanOptionalText(value, maxLength) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text ? text.slice(0, maxLength) : null
}

function parseReminder(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.length > 64) return undefined
  const timestamp = Date.parse(value)
  return Number.isNaN(timestamp) ? undefined : new Date(timestamp).toISOString()
}

function hasControlledOutcomeReview(status, note) {
  if (typeof note !== 'string') return false
  const config = status === 'WON'
    ? [WON_REVIEW_NOTE_PREFIX, WON_REVIEW_LABELS]
    : status === 'LOST'
      ? [LOST_REVIEW_NOTE_PREFIX, LOST_REVIEW_LABELS]
      : null
  if (!config) return false
  const [prefix, labels] = config
  if (!note.startsWith(prefix)) return false
  const label = note.slice(prefix.length).trim()
  return labels.has(label)
}

function validateMutation(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const status = typeof body.status === 'string' ? body.status : ''
  if (!FOLLOWUP_STATUSES.has(status)) return null
  const mutationId = typeof body.mutation_id === 'string' ? body.mutation_id.trim() : ''
  if (!/^followup:[0-9a-fA-F-]{36}$/.test(mutationId)) return null
  const note = cleanOptionalText(body.note, 2000)
  if (note === undefined) return null
  const remindAt = parseReminder(body.remind_at)
  if (remindAt === undefined) return null
  const reason = cleanOptionalText(body.reason, 100)
  if (reason === undefined) return null
  if (status === 'NOT_FIT' && (!reason || !NOT_FIT_REASONS.has(reason))) return null
  if (status !== 'NOT_FIT' && reason) return null
  const reminderSupplied = Object.prototype.hasOwnProperty.call(body, 'remind_at')
  if (REMINDER_TERMINAL_STATUSES.has(status) && reminderSupplied && remindAt) return null
  return {
    status,
    mutation_id: mutationId,
    note,
    reason: status === 'NOT_FIT' ? reason : null,
    remind_at: remindAt,
    reminder_supplied: reminderSupplied,
  }
}

async function followupState(sql, user, id, mutationInserted) {
  const rows = await sql`
    SELECT id, status, remind_at
    FROM private_followups
    WHERE user_id = ${user.id}
      AND organization_id = ${user.organization_id}
      AND opportunity_id = ${id}
    LIMIT 1
  `
  const followup = rows[0] || null
  if (!followup) {
    return {
      schema_version: '0.1',
      opportunity_id: id,
      current_status: 'NEW',
      remind_at: null,
      history: [],
      profile_learning: null,
      ...(mutationInserted === undefined ? {} : { mutation_inserted: mutationInserted }),
    }
  }
  const history = await sql`
    SELECT id, status, note, reason, remind_at, created_at
    FROM private_followup_events
    WHERE followup_id = ${followup.id} AND user_id = ${user.id}
    ORDER BY created_at DESC, id DESC
    LIMIT 200
  `
  return {
    schema_version: '0.1',
    opportunity_id: id,
    current_status: followup.status,
    remind_at: followup.remind_at ? new Date(followup.remind_at).toISOString() : null,
    history: history.map((row) => ({
      id: row.id,
      status: row.status,
      note: row.note,
      reason: row.reason,
      remind_at: row.remind_at ? new Date(row.remind_at).toISOString() : null,
      at: new Date(row.created_at).toISOString(),
      actor: '当前用户',
    })),
    profile_learning: null,
    ...(mutationInserted === undefined ? {} : { mutation_inserted: mutationInserted }),
  }
}

async function existingFollowupSnapshot(sql, user, id) {
  const rows = await sql`
    SELECT public_snapshot
    FROM private_followups
    WHERE user_id = ${user.id}
      AND organization_id = ${user.organization_id}
      AND opportunity_id = ${id}
    LIMIT 1
  `
  return rows[0]?.public_snapshot ?? null
}

async function followupRoute(request, response, user) {
  if (!allow(request, response, ['GET', 'POST'])) return
  const id = opportunityId(request)
  if (!id) return sendJson(response, 400, { error: 'OPPORTUNITY_ID_INVALID' })
  const sql = privateDb()
  try {
    if (request.method === 'GET') {
      return sendJson(response, 200, await followupState(sql, user, id))
    }

    const mutation = validateMutation(readJsonBody(request))
    if (!mutation) return sendJson(response, 400, { error: 'FOLLOWUP_MUTATION_INVALID' })

    let card = null
    let snapshotUnavailable = false
    try {
      const snapshot = await loadVerifiedSnapshot()
      card = findVerifiedSnapshotCard(snapshot, id)
    } catch (error) {
      snapshotUnavailable = true
      console.warn('verified snapshot unavailable during private followup mutation', {
        opportunity_id: id,
        error: error instanceof Error ? error.message : 'UNKNOWN',
      })
    }

    const storedSnapshot = card ? null : await existingFollowupSnapshot(sql, user, id)
    if (!card && !storedSnapshot) {
      return sendJson(
        response,
        snapshotUnavailable ? 503 : 404,
        { error: snapshotUnavailable ? 'VERIFIED_SNAPSHOT_UNAVAILABLE' : 'VERIFIED_OPPORTUNITY_NOT_FOUND' },
      )
    }
    const publicSnapshot = card ? publicSnapshotForFollowup(card) : storedSnapshot
    let mutationInserted = false

    await sql.begin(async (tx) => {
      const existingMutation = await tx`
        SELECT id FROM private_followup_events
        WHERE user_id = ${user.id} AND mutation_id = ${mutation.mutation_id}
        LIMIT 1
      `
      if (existingMutation.length) return

      const newFollowupId = randomUUID()
      await tx`
        INSERT INTO private_followups (
          id, organization_id, user_id, opportunity_id, status, public_snapshot
        ) VALUES (
          ${newFollowupId}, ${user.organization_id}, ${user.id}, ${id}, 'NEW', ${tx.json(publicSnapshot)}
        )
        ON CONFLICT (user_id, opportunity_id) DO UPDATE SET
          public_snapshot = EXCLUDED.public_snapshot
      `
      const followupRows = await tx`
        SELECT id, status, remind_at FROM private_followups
        WHERE user_id = ${user.id}
          AND organization_id = ${user.organization_id}
          AND opportunity_id = ${id}
        FOR UPDATE
      `
      const followup = followupRows[0]
      if (!followup) throw new Error('FOLLOWUP_UPSERT_FAILED')

      if (
        (mutation.status === 'WON' || mutation.status === 'LOST') &&
        followup.status !== mutation.status &&
        !hasControlledOutcomeReview(mutation.status, mutation.note)
      ) {
        throw new Error('FOLLOWUP_OUTCOME_REVIEW_REQUIRED')
      }

      let nextReminder = followup.remind_at ? new Date(followup.remind_at).toISOString() : null
      if (mutation.reminder_supplied) nextReminder = mutation.remind_at
      else if (REMINDER_TERMINAL_STATUSES.has(mutation.status)) nextReminder = null

      const inserted = await tx`
        INSERT INTO private_followup_events (
          id, followup_id, user_id, mutation_id, status, note, reason, remind_at
        ) VALUES (
          ${randomUUID()}, ${followup.id}, ${user.id}, ${mutation.mutation_id},
          ${mutation.status}, ${mutation.note}, ${mutation.reason}, ${mutation.remind_at}
        )
        ON CONFLICT (user_id, mutation_id) WHERE mutation_id IS NOT NULL DO NOTHING
        RETURNING id
      `
      if (!inserted.length) return

      await tx`
        UPDATE private_followups
        SET status = ${mutation.status}, remind_at = ${nextReminder},
            public_snapshot = ${tx.json(publicSnapshot)}, updated_at = now()
        WHERE id = ${followup.id}
          AND user_id = ${user.id}
          AND organization_id = ${user.organization_id}
      `
      mutationInserted = true
    })

    return sendJson(response, 200, await followupState(sql, user, id, mutationInserted))
  } catch (error) {
    if (error instanceof Error && error.message === 'FOLLOWUP_OUTCOME_REVIEW_REQUIRED') {
      return sendJson(response, 400, { error: 'FOLLOWUP_OUTCOME_REVIEW_REQUIRED' })
    }
    console.error('private followup request failed', {
      opportunity_id: id,
      error: error instanceof Error ? error.message : 'UNKNOWN',
    })
    return sendJson(response, 500, { error: 'FOLLOWUP_REQUEST_FAILED' })
  }
}

function nullableText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function nullableNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function sanitizeStoredProducts(value) {
  if (!Array.isArray(value)) return []
  const result = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const name = nullableText(item.name ?? item.raw_name ?? item.product_name)
    if (!name) continue
    result.push({
      name,
      category: nullableText(item.category),
      quantity: nullableText(item.quantity),
      specification: nullableText(item.specification),
    })
    if (result.length >= 50) break
  }
  return result
}

function sanitizeStoredContact(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const contact = {
    name: nullableText(value.name),
    title: nullableText(value.title),
    phone: nullableText(value.phone),
    email: nullableText(value.email),
  }
  return Object.values(contact).some(Boolean) ? contact : null
}

function sanitizeStoredSnapshot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const rawFacts = value.facts
  if (!rawFacts || typeof rawFacts !== 'object' || Array.isArray(rawFacts)) return null
  const facts = {
    project_number: nullableText(rawFacts.project_number),
    project_name: nullableText(rawFacts.project_name),
    buyer_name: nullableText(rawFacts.buyer_name),
    hospital_name: nullableText(rawFacts.hospital_name),
    department: nullableText(rawFacts.department),
    region: nullableText(rawFacts.region),
    lifecycle_state: nullableText(rawFacts.lifecycle_state),
    notice_type: nullableText(rawFacts.notice_type),
    published_at: nullableText(rawFacts.published_at),
    registration_deadline: nullableText(rawFacts.registration_deadline),
    registration_deadline_date: nullableText(rawFacts.registration_deadline_date),
    bid_deadline: nullableText(rawFacts.bid_deadline),
    expected_procurement_at: nullableText(rawFacts.expected_procurement_at),
    budget_cny: nullableNumber(rawFacts.budget_cny),
    procurement_method: nullableText(rawFacts.procurement_method),
    product_categories: snapshotStringArray(rawFacts.product_categories),
    product_items: sanitizeStoredProducts(rawFacts.product_items),
    public_contact: sanitizeStoredContact(rawFacts.public_contact),
    verification_status: nullableText(rawFacts.verification_status),
    coverage_status: nullableText(rawFacts.coverage_status),
  }
  const evidenceSourceUrls = Array.isArray(value.evidence_source_urls)
    ? value.evidence_source_urls
        .filter((item) => typeof item === 'string' && /^https:\/\//i.test(item))
        .slice(0, 50)
    : []
  return { facts, evidence_source_urls: evidenceSourceUrls }
}

function followedItemFromRow(row) {
  if (!FOLLOWUP_STATUSES.has(row.status)) return null
  const snapshot = sanitizeStoredSnapshot(row.public_snapshot)
  if (!snapshot) return null
  return {
    opportunity_id: row.opportunity_id,
    followup_status: row.status,
    remind_at: row.remind_at ? new Date(row.remind_at).toISOString() : null,
    latest_note: nullableText(row.latest_note),
    followup_updated_at: new Date(row.updated_at).toISOString(),
    facts: snapshot.facts,
    evidence_source_urls: snapshot.evidence_source_urls,
  }
}

async function followedRoute(request, response, user) {
  if (!allow(request, response, ['GET'])) return
  const rawRequestedId = firstQuery(request, 'id')
  const requestedId = rawRequestedId === undefined ? null : opportunityId(request)
  if (rawRequestedId !== undefined && !requestedId) {
    return sendJson(response, 400, { error: 'OPPORTUNITY_ID_INVALID' })
  }

  const rawView = firstQuery(request, 'view')
  const view = typeof rawView === 'string' ? rawView.trim() : ''
  if (view && view !== 'status-index') {
    return sendJson(response, 400, { error: 'FOLLOWED_VIEW_INVALID' })
  }

  const rawOffset = firstQuery(request, 'offset')
  const offset = rawOffset === undefined ? 0 : Number(rawOffset)
  if (!Number.isInteger(offset) || offset < 0 || offset > 10000) {
    return sendJson(response, 400, { error: 'FOLLOWED_OFFSET_INVALID' })
  }

  const sql = privateDb()
  try {
    if (requestedId) {
      const rows = await sql`
        SELECT
          f.opportunity_id, f.status, f.remind_at, f.public_snapshot, f.updated_at,
          (
            SELECT e.note FROM private_followup_events e
            WHERE e.followup_id = f.id AND e.user_id = ${user.id}
              AND e.note IS NOT NULL AND length(trim(e.note)) > 0
            ORDER BY e.created_at DESC, e.id DESC LIMIT 1
          ) AS latest_note
        FROM private_followups f
        WHERE f.user_id = ${user.id}
          AND f.organization_id = ${user.organization_id}
          AND f.opportunity_id = ${requestedId}
        LIMIT 1
      `
      const item = rows[0] ? followedItemFromRow(rows[0]) : null
      if (!item) return sendJson(response, 404, { error: 'FOLLOWED_OPPORTUNITY_NOT_FOUND' })
      return sendJson(response, 200, {
        schema_version: '0.1', mode: 'FOLLOWED_OPPORTUNITY', item,
      })
    }

    if (view === 'status-index') {
      const rows = await sql`
        SELECT opportunity_id, status, remind_at, updated_at
        FROM private_followups
        WHERE user_id = ${user.id} AND organization_id = ${user.organization_id}
        ORDER BY updated_at DESC, id DESC
        LIMIT 5001
      `
      const truncated = rows.length > 5000
      const items = rows.slice(0, 5000).flatMap((row) =>
        FOLLOWUP_STATUSES.has(row.status)
          ? [{
              opportunity_id: row.opportunity_id,
              followup_status: row.status,
              remind_at: row.remind_at ? new Date(row.remind_at).toISOString() : null,
              followup_updated_at: new Date(row.updated_at).toISOString(),
            }]
          : [],
      )
      return sendJson(response, 200, {
        schema_version: '0.1',
        mode: 'FOLLOWED_STATUS_INDEX',
        count: items.length,
        truncated,
        items,
      })
    }

    const rows = await sql`
      SELECT
        f.opportunity_id, f.status, f.remind_at, f.public_snapshot, f.updated_at,
        (
          SELECT e.note FROM private_followup_events e
          WHERE e.followup_id = f.id AND e.user_id = ${user.id}
            AND e.note IS NOT NULL AND length(trim(e.note)) > 0
          ORDER BY e.created_at DESC, e.id DESC LIMIT 1
        ) AS latest_note
      FROM private_followups f
      WHERE f.user_id = ${user.id} AND f.organization_id = ${user.organization_id}
      ORDER BY f.updated_at DESC, f.id DESC
      LIMIT 101 OFFSET ${offset}
    `
    const hasMore = rows.length > 100
    const items = rows.slice(0, 100).map(followedItemFromRow).filter(Boolean)
    return sendJson(response, 200, {
      schema_version: '0.1',
      mode: 'FOLLOWED_OPPORTUNITIES',
      offset,
      count: items.length,
      has_more: hasMore,
      items,
    })
  } catch (error) {
    console.error('private followed request failed', {
      opportunity_id: requestedId,
      view,
      offset,
      error: error instanceof Error ? error.message : 'UNKNOWN',
    })
    return sendJson(response, 500, { error: 'FOLLOWED_REQUEST_FAILED' })
  }
}

function reminderPublicFacts(snapshot) {
  return {
    buyer_name: snapshot?.facts?.buyer_name ?? null,
    hospital_name: snapshot?.facts?.hospital_name ?? null,
    project_name: snapshot?.facts?.project_name ?? null,
  }
}

function reminderKey(userId, opportunity, remindAt) {
  const digest = createHash('sha256')
    .update(`${userId}\n${opportunity}\n${new Date(remindAt).toISOString()}`)
    .digest('hex')
  return `mrem_${digest}`
}

async function dueReminderRows(sql, user, limit = 20) {
  return sql`
    SELECT
      f.opportunity_id, f.status, f.remind_at, f.public_snapshot,
      (
        SELECT e.note FROM private_followup_events e
        WHERE e.followup_id = f.id AND e.user_id = ${user.id}
          AND e.note IS NOT NULL AND length(trim(e.note)) > 0
        ORDER BY e.created_at DESC, e.id DESC LIMIT 1
      ) AS latest_note
    FROM private_followups f
    WHERE f.user_id = ${user.id}
      AND f.organization_id = ${user.organization_id}
      AND f.status NOT IN ('WON', 'LOST', 'NOT_FIT', 'ARCHIVED')
      AND f.remind_at IS NOT NULL
      AND f.remind_at <= now()
    ORDER BY f.remind_at ASC, f.updated_at ASC
    LIMIT ${limit}
  `
}

async function remindersRoute(request, response, user) {
  if (!allow(request, response, ['GET'])) return
  const sql = privateDb()
  try {
    const rows = await dueReminderRows(sql, user, 20)
    const reminders = []
    for (const row of rows) {
      if (!FOLLOWUP_STATUSES.has(row.status) || !row.remind_at) continue
      const snapshot = sanitizeStoredSnapshot(row.public_snapshot)
      if (!snapshot) continue
      const remindAt = new Date(row.remind_at).toISOString()
      reminders.push({
        reminder_id: reminderKey(user.id, row.opportunity_id, remindAt),
        opportunity_id: row.opportunity_id,
        followup_status: row.status,
        remind_at: remindAt,
        note: nullableText(row.latest_note),
        facts: reminderPublicFacts(snapshot),
      })
    }
    return sendJson(response, 200, {
      schema_version: '0.1', mode: 'FOLLOWUP_REMINDER_INBOX', count: reminders.length, reminders,
    })
  } catch (error) {
    console.error('private reminder inbox failed', { error: error instanceof Error ? error.message : 'UNKNOWN' })
    return sendJson(response, 500, { error: 'REMINDER_REQUEST_FAILED' })
  }
}

async function reminderAckRoute(request, response, user) {
  if (!allow(request, response, ['POST'])) return
  const id = reminderId(request)
  if (!id) return sendJson(response, 400, { error: 'REMINDER_ID_INVALID' })
  const sql = privateDb()
  try {
    const rows = await dueReminderRows(sql, user, 100)
    const row = rows.find((item) =>
      item.remind_at && reminderKey(user.id, item.opportunity_id, item.remind_at) === id,
    )
    if (!row) return sendJson(response, 404, { error: 'REMINDER_NOT_FOUND' })

    await sql`
      UPDATE private_followups
      SET remind_at = NULL, updated_at = now()
      WHERE user_id = ${user.id}
        AND organization_id = ${user.organization_id}
        AND opportunity_id = ${row.opportunity_id}
        AND remind_at = ${row.remind_at}
    `
    return sendJson(response, 200, {
      schema_version: '0.1', reminder_id: id, acknowledged: true,
    })
  } catch (error) {
    console.error('private reminder acknowledge failed', {
      reminder_id: id,
      error: error instanceof Error ? error.message : 'UNKNOWN',
    })
    return sendJson(response, 500, { error: 'REMINDER_ACK_FAILED' })
  }
}

async function currentFeedback(sql, userId, id) {
  const rows = await sql`
    SELECT value, updated_at FROM private_recommendation_feedback
    WHERE user_id = ${userId} AND opportunity_id = ${id}
    LIMIT 1
  `
  const row = rows[0] || null
  return {
    schema_version: '0.1',
    opportunity_id: id,
    value: row?.value ?? null,
    updated_at: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
  }
}


const PRODUCT_EVENT_NAMES = new Set([
  'today_viewed', 'opportunity_viewed', 'followup_updated', 'feedback_submitted', 'client_error',
])
const PRODUCT_EVENT_PROPERTY_KEYS = new Set([
  'status', 'value', 'market_code', 'source', 'has_legal_window', 'has_official_notice',
  'error_name', 'error_message', 'path', 'build',
])
// Per-key string length caps; every other allowlisted key defaults to 64.
const PRODUCT_EVENT_PROPERTY_LIMITS = { error_message: 200, path: 128, error_name: 64, build: 40 }
const MAX_PRODUCT_EVENT_BATCH = 20

function sanitizeProductEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const name = typeof raw.name === 'string' ? raw.name : ''
  if (!PRODUCT_EVENT_NAMES.has(name)) return null
  let opportunityId = null
  if (raw.opportunity_id != null) {
    if (typeof raw.opportunity_id !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/.test(raw.opportunity_id.trim())) {
      return null
    }
    opportunityId = raw.opportunity_id.trim()
  }
  const properties = {}
  if (raw.properties != null) {
    if (typeof raw.properties !== 'object' || Array.isArray(raw.properties)) return null
    for (const [key, value] of Object.entries(raw.properties)) {
      if (!PRODUCT_EVENT_PROPERTY_KEYS.has(key)) return null
      if (value === null || typeof value === 'boolean') properties[key] = value
      else if (typeof value === 'string' && value.length <= (PRODUCT_EVENT_PROPERTY_LIMITS[key] ?? 64)) properties[key] = value
      else if (typeof value === 'number' && Number.isFinite(value)) properties[key] = value
      else return null
    }
  }
  return { name, opportunity_id: opportunityId, properties }
}

async function productEventRoute(request, response, user) {
  if (!allow(request, response, ['POST'])) return
  const body = readJsonBody(request)
  const rawEvents = Array.isArray(body?.events) ? body.events : null
  if (!rawEvents || rawEvents.length === 0 || rawEvents.length > MAX_PRODUCT_EVENT_BATCH) {
    return sendJson(response, 400, { error: 'PRODUCT_EVENT_BATCH_INVALID' })
  }
  const events = rawEvents.map(sanitizeProductEvent)
  if (events.some((event) => event === null)) {
    return sendJson(response, 400, { error: 'PRODUCT_EVENT_INVALID' })
  }
  const sql = privateDb()
  try {
    await ensurePrivateSchema()
    for (const event of events) {
      await sql`
        INSERT INTO private_product_events (
          user_id, organization_id, event_name, opportunity_id, properties
        ) VALUES (
          ${user.id}, ${user.organization_id}, ${event.name}, ${event.opportunity_id},
          ${sql.json(event.properties)}
        )
      `
    }
    return sendJson(response, 200, { schema_version: '0.1', accepted: events.length })
  } catch (error) {
    console.error('private product events failed', {
      error: error instanceof Error ? error.message : 'UNKNOWN',
    })
    return sendJson(response, 500, { error: 'PRODUCT_EVENTS_REQUEST_FAILED' })
  }
}

async function feedbackRoute(request, response, user) {
  if (!allow(request, response, ['GET', 'PUT', 'DELETE'])) return
  const id = opportunityId(request)
  if (!id) return sendJson(response, 400, { error: 'OPPORTUNITY_ID_INVALID' })
  const sql = privateDb()
  try {
    if (request.method === 'GET') {
      return sendJson(response, 200, await currentFeedback(sql, user.id, id))
    }
    if (request.method === 'DELETE') {
      await sql`DELETE FROM private_recommendation_feedback WHERE user_id = ${user.id} AND opportunity_id = ${id}`
      return sendJson(response, 200, {
        schema_version: '0.1', opportunity_id: id, value: null, updated_at: null,
      })
    }

    const body = readJsonBody(request)
    const value = typeof body?.value === 'string' ? body.value : ''
    if (!FEEDBACK_VALUES.has(value)) return sendJson(response, 400, { error: 'FEEDBACK_VALUE_INVALID' })
    const snapshot = await loadVerifiedSnapshot()
    if (!findVerifiedSnapshotCard(snapshot, id)) {
      return sendJson(response, 404, { error: 'VERIFIED_OPPORTUNITY_NOT_FOUND' })
    }
    await sql`
      INSERT INTO private_recommendation_feedback (
        user_id, opportunity_id, value, created_at, updated_at
      ) VALUES (${user.id}, ${id}, ${value}, now(), now())
      ON CONFLICT (user_id, opportunity_id) DO UPDATE SET
        value = EXCLUDED.value, updated_at = now()
    `
    return sendJson(response, 200, await currentFeedback(sql, user.id, id))
  } catch (error) {
    console.error('private recommendation feedback failed', {
      opportunity_id: id,
      error: error instanceof Error ? error.message : 'UNKNOWN',
    })
    return sendJson(response, 500, { error: 'FEEDBACK_REQUEST_FAILED' })
  }
}

export default async function handler(request, response) {
  if (!privateDatabaseConfigured()) {
    return sendJson(response, 503, { error: 'PRIVATE_DATABASE_NOT_CONFIGURED' })
  }
  let user
  try {
    user = await authenticatedUser(request)
  } catch (error) {
    console.error('private session lookup failed', { error: error instanceof Error ? error.message : 'UNKNOWN' })
    return sendJson(response, 500, { error: 'SESSION_LOOKUP_FAILED' })
  }
  if (!user) return sendJson(response, 401, { error: 'AUTH_REQUIRED' })

  const route = routeName(request)
  if (route === 'today') return todayRoute(request, response, user)
  if (route === 'opportunity') return opportunityRoute(request, response, user)
  if (route === 'followup') return followupRoute(request, response, user)
  if (route === 'followed') return followedRoute(request, response, user)
  if (route === 'reminders') return remindersRoute(request, response, user)
  if (route === 'reminder-ack') return reminderAckRoute(request, response, user)
  if (route === 'feedback') return feedbackRoute(request, response, user)
  if (route === 'product-event') return productEventRoute(request, response, user)
  return sendJson(response, 404, { error: 'PRIVATE_ROUTE_NOT_FOUND' })
}
