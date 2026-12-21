import { validateCollectorAuditEvent, buildCollectorAuditUpsertQuery } from '../api/_collectorAudit.js'
import snapshotHandler from '../api/public-snapshot.js'

function expect(value, code) {
  if (!value) throw new Error(code)
}
function response() {
  return {
    statusCode: null, body: null, headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v },
    status(v) { this.statusCode = v; return this },
    json(v) { this.body = v; return this },
  }
}
const valid = {
  schema_version: '0.1', cycle_id: 'prod:2026-11-27',
  cycle_as_of: '2026-11-27T00:27:29.158Z',
  stage: 'ccgp', status: 'FAILED', outcome: 'SOURCE_UNAVAILABLE',
  error_code: 'SOURCE_UNAVAILABLE', attempt_count: 1,
  new_verified_record_count: 0,
  reported_at: '2026-12-01T00:29:30.000Z',
}
const good = validateCollectorAuditEvent(valid)
expect(good.id === 'prod:2026-11-27:ccgp', 'AUDIT_STABLE_STAGE_ID')
expect(good.new_verified_record_count === 0, 'AUDIT_ZERO_IS_FACT')
expect(good.reported_at === valid.reported_at, 'AUDIT_REPORTED_AT_PRESERVED')
const upsert = buildCollectorAuditUpsertQuery()
expect(upsert.includes("public_collector_runs.status = 'COMPLETED'"), 'AUDIT_COMPLETED_IMMUTABLE')
expect(upsert.includes("public_collector_runs.status = 'FAILED' AND EXCLUDED.status = 'RUNNING'"),
  'AUDIT_FAILED_CANNOT_DOWNGRADE_TO_RUNNING')
expect(upsert.split("public_collector_runs.status = 'FAILED' AND EXCLUDED.status = 'RUNNING'").length - 1 === 3,
  'AUDIT_FAILED_GUARD_APPLIES_TO_ALL_MUTABLE_COLUMNS')
expect(upsert.includes("WHEN COALESCE(") && upsert.includes("THEN EXCLUDED.summary"),
  'AUDIT_NEWER_TERMINAL_EVENTS_STILL_APPLY')
expect(upsert.includes("summary->>'reported_at'"), 'AUDIT_STALE_EVENT_ORDERING')
expect(upsert.includes('EXCLUDED.summary'), 'AUDIT_NEWER_EVENT_APPLIED')
expect(upsert.includes("public_collector_runs.source_id = 'ccgp'") &&
  upsert.includes("'RECOVERY_QUEUED', 'RECOVERY_ENQUEUE_UNCONFIRMED'") &&
  upsert.includes("'COLLECTOR_LOCAL_RECOVERY_ENQUEUE_UNCONFIRMED'") &&
  upsert.includes("'CCGP_HTTP_429'"),
  'AUDIT_ORIGINAL_CCGP_FAILURE_IMMUTABLE_DURING_RECOVERY')
const recovery = validateCollectorAuditEvent({
  ...valid, stage: 'ccgp_recovery', status: 'COMPLETED', outcome: 'LOCAL_RECOVERY_ISOLATED',
})
expect(recovery.id === valid.cycle_id + ':ccgp_recovery', 'AUDIT_LOCAL_RECOVERY_SEPARATE_ID')
for (const invalid of [
  { ...valid, stage: 'invalid' }, { ...valid, status: 'SKIPPED' },
  { ...valid, reported_at: 'not-a-date' },
  { ...valid, cycle_id: 'prod:bad' }, { ...valid, outcome: 'https://secret.example/token' },
  { ...valid, error_code: 'bad token' }, { ...valid, new_verified_record_count: -1 },
  { ...valid, extra: 'x'.repeat(1600) },
]) {
  let rejected = false
  try { validateCollectorAuditEvent(invalid) } catch { rejected = true }
  expect(rejected, 'AUDIT_INVALID_PAYLOAD_ACCEPTED')
}
const oldEnv = process.env.VERCEL_ENV
const oldToken = process.env.VERIFIED_SNAPSHOT_PUBLISH_TOKEN
try {
  process.env.VERCEL_ENV = 'preview'
  process.env.VERIFIED_SNAPSHOT_PUBLISH_TOKEN = 'synthetic-audit-test-token-123456'
  let res = response()
  await snapshotHandler({ method: 'PATCH', body: valid,
    headers: { authorization: 'Bearer synthetic-audit-test-token-123456' } }, res)
  expect(res.statusCode === 403, 'AUDIT_PREVIEW_REJECTED')
  process.env.VERCEL_ENV = 'production'
  res = response()
  await snapshotHandler({ method: 'PATCH', body: valid,
    headers: { authorization: 'Bearer invalid' } }, res)
  expect(res.statusCode === 401, 'AUDIT_INVALID_BEARER_REJECTED')
  res = response()
  await snapshotHandler({ method: 'PATCH', body: valid, headers: {} }, res)
  expect(res.statusCode === 401, 'AUDIT_MISSING_BEARER_REJECTED')
} finally {
  if (oldEnv === undefined) delete process.env.VERCEL_ENV
  else process.env.VERCEL_ENV = oldEnv
  if (oldToken === undefined) delete process.env.VERIFIED_SNAPSHOT_PUBLISH_TOKEN
  else process.env.VERIFIED_SNAPSHOT_PUBLISH_TOKEN = oldToken
}
import { readFile } from 'node:fs/promises'
const auditSource = await readFile(new URL('../api/_collectorAudit.js', import.meta.url), 'utf8')
expect(auditSource.includes('sql.json(summary)'), 'AUDIT_SUMMARY_TYPED_JSONB')
expect(!auditSource.includes('JSON.stringify(summary)'), 'AUDIT_SUMMARY_NOT_JSONB_STRING')
const pyproject = await readFile(new URL('../pyproject.toml', import.meta.url), 'utf8')
expect(pyproject.includes('"vercel==0.13.3"'), 'VERCEL_PYTHON_SDK_VERSION_PINNED')
expect(pyproject.includes('"vercel-queue==0.11.2"'), 'VERCEL_QUEUE_SDK_VERSION_PINNED')
const failedGuardFixture = await readFile(
  new URL('../pipeline/tests/sql/test_collector_audit_failed_guard.sql', import.meta.url), 'utf8')
for (const id of ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8', 'T9']) {
  expect(failedGuardFixture.includes('-- ' + id + ':'), 'AUDIT_FAILED_GUARD_FIXTURE_' + id)
}
expect(failedGuardFixture.includes('ON CONFLICT (id) DO UPDATE SET'),
  'AUDIT_FAILED_GUARD_POSTGRES_UPSERT_FIXTURE')
expect(failedGuardFixture.trimEnd().endsWith('ROLLBACK;'),
  'AUDIT_FAILED_GUARD_TRANSACTION_ROLLBACK')
console.log('Collector audit contracts: PASS')
