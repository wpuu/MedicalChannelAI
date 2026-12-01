-- PostgreSQL integration regression for buildCollectorAuditUpsertQuery().
-- Run only inside a transaction. Uses a TEMP table shadowing the production
-- table name; no production row is read or changed. Final ROLLBACK is required.
BEGIN;

CREATE TEMP TABLE public_collector_runs (
  id text PRIMARY KEY,
  region_code text NOT NULL,
  source_id text NOT NULL,
  status text NOT NULL,
  started_at timestamptz NOT NULL,
  completed_at timestamptz,
  summary jsonb NOT NULL
) ON COMMIT DROP;

INSERT INTO public_collector_runs
(id, region_code, source_id, status, started_at, completed_at, summary)
VALUES
-- T1 seed: the actual 2026-11-29 generic CCGP failure class.
('prod:2026-11-29:ccgp', 'CN-MULTI', 'ccgp', 'FAILED',
 '2026-11-29T00:27:30Z', '2026-11-29T00:27:32Z',
 '{"cycle_id":"prod:2026-11-29","outcome":"FAILED","error_code":"COLLECTOR_STAGE_BLOCKED","reported_at":"2026-11-29T00:27:32Z","attempt_count":1}'::jsonb),
-- T2 seed: an ordinary source failure for stale RUNNING ordering.
('prod:2026-11-29:teda', 'CN-MULTI', 'teda', 'FAILED',
 '2026-11-29T00:27:30Z', '2026-11-29T00:27:32Z',
 '{"cycle_id":"prod:2026-11-29","outcome":"FAILED","error_code":"SOURCE_ERROR","reported_at":"2026-11-29T00:27:32Z","attempt_count":1}'::jsonb),
-- T3 seed: an ordinary FAILED row eligible for a newer successful terminal event.
('prod:2026-11-29:tjmugh', 'CN-MULTI', 'tjmugh', 'FAILED',
 '2026-11-29T00:27:30Z', '2026-11-29T00:27:32Z',
 '{"cycle_id":"prod:2026-11-29","outcome":"FAILED","error_code":"SOURCE_ERROR","reported_at":"2026-11-29T00:27:32Z","attempt_count":1}'::jsonb),
-- T4 seed: an ordinary FAILED row eligible for a newer FAILED terminal event.
('prod:2026-11-29:tjnothop', 'CN-MULTI', 'tjnothop', 'FAILED',
 '2026-11-29T00:27:30Z', '2026-11-29T00:27:32Z',
 '{"cycle_id":"prod:2026-11-29","outcome":"FAILED","error_code":"SOURCE_ERROR","reported_at":"2026-11-29T00:27:32Z","attempt_count":1}'::jsonb),
-- T5 seed: COMPLETED remains immutable.
('prod:2026-11-29:publish', 'CN-MULTI', 'publish', 'COMPLETED',
 '2026-11-29T00:29:00Z', '2026-11-29T00:29:30Z',
 '{"cycle_id":"prod:2026-11-29","outcome":"PUBLISHED","reported_at":"2026-11-29T00:29:30Z"}'::jsonb),
-- T6 seed: the existing CCGP special access-restriction protection.
('prod:2026-11-28:ccgp', 'CN-MULTI', 'ccgp', 'FAILED',
 '2026-11-28T00:27:30Z', '2026-11-28T00:27:32Z',
 '{"cycle_id":"prod:2026-11-28","outcome":"FAILED","error_code":"CCGP_HTTP_429","reported_at":"2026-11-28T00:27:32Z","attempt_count":1}'::jsonb),
-- T9 seed: recovery is a separate source row and may reach a newer terminal state.
('prod:2026-11-29:ccgp_recovery', 'CN-MULTI', 'ccgp_recovery', 'FAILED',
 '2026-11-29T00:28:00Z', '2026-11-29T00:28:05Z',
 '{"cycle_id":"prod:2026-11-29","outcome":"LOCAL_RECOVERY_UNCONFIRMED","error_code":"COLLECTOR_LOCAL_RECOVERY_UNCONFIRMED","reported_at":"2026-11-29T00:28:05Z","attempt_count":1}'::jsonb);

INSERT INTO public_collector_runs
(id, region_code, source_id, status, started_at, completed_at, summary)
VALUES
-- T1: generic COLLECTOR_STAGE_BLOCKED FAILED must resist a later RUNNING.
('prod:2026-11-29:ccgp', 'CN-MULTI', 'ccgp', 'RUNNING',
 '2026-12-01T12:00:00Z', NULL,
 '{"cycle_id":"prod:2026-11-29","outcome":"QUEUE_DELIVERED","reported_at":"2026-12-01T12:00:00Z"}'::jsonb),
-- T2: older RUNNING must not overwrite a newer FAILED.
('prod:2026-11-29:teda', 'CN-MULTI', 'teda', 'RUNNING',
 '2026-11-28T12:00:00Z', NULL,
 '{"cycle_id":"prod:2026-11-29","outcome":"QUEUE_DELIVERED","reported_at":"2026-11-28T12:00:00Z"}'::jsonb),
-- T3: a newer successful terminal result is allowed to close an ordinary FAILED.
('prod:2026-11-29:tjmugh', 'CN-MULTI', 'tjmugh', 'COMPLETED',
 '2026-12-01T12:01:00Z', '2026-12-01T12:01:00Z',
 '{"cycle_id":"prod:2026-11-29","outcome":"COMPLETED","reported_at":"2026-12-01T12:01:00Z","attempt_count":2}'::jsonb),
-- T4: a newer terminal FAILED result is allowed to replace an older FAILED result.
('prod:2026-11-29:tjnothop', 'CN-MULTI', 'tjnothop', 'FAILED',
 '2026-12-01T12:02:00Z', '2026-12-01T12:02:00Z',
 '{"cycle_id":"prod:2026-11-29","outcome":"FAILED","error_code":"RETRY_FAILED","reported_at":"2026-12-01T12:02:00Z","attempt_count":2}'::jsonb),
-- T5: COMPLETED must resist even a later RUNNING.
('prod:2026-11-29:publish', 'CN-MULTI', 'publish', 'RUNNING',
 '2026-12-01T12:03:00Z', NULL,
 '{"cycle_id":"prod:2026-11-29","outcome":"QUEUE_DELIVERED","reported_at":"2026-12-01T12:03:00Z"}'::jsonb),
-- T6: the existing CCGP special FAILED protection remains intact.
('prod:2026-11-28:ccgp', 'CN-MULTI', 'ccgp', 'RUNNING',
 '2026-12-01T12:04:00Z', NULL,
 '{"cycle_id":"prod:2026-11-28","outcome":"QUEUE_DELIVERED","reported_at":"2026-12-01T12:04:00Z"}'::jsonb),
-- T7: a new daily CCGP row is inserted normally.
('prod:2026-12-02:ccgp', 'CN-MULTI', 'ccgp', 'RUNNING',
 '2026-12-02T00:20:00Z', NULL,
 '{"cycle_id":"prod:2026-12-02","outcome":"QUEUE_DELIVERED","reported_at":"2026-12-02T00:20:00Z"}'::jsonb),
-- T8: ccgp_recovery inserts under its independent stage ID.
('prod:2026-12-02:ccgp_recovery', 'CN-MULTI', 'ccgp_recovery', 'RUNNING',
 '2026-12-02T00:20:20Z', NULL,
 '{"cycle_id":"prod:2026-12-02","outcome":"QUEUE_DELIVERED","reported_at":"2026-12-02T00:20:20Z"}'::jsonb),
-- T9: a newer recovery terminal result is allowed to replace recovery FAILED.
('prod:2026-11-29:ccgp_recovery', 'CN-MULTI', 'ccgp_recovery', 'COMPLETED',
 '2026-12-01T12:05:00Z', '2026-12-01T12:05:00Z',
 '{"cycle_id":"prod:2026-11-29","outcome":"LOCAL_RECOVERY_ISOLATED","reported_at":"2026-12-01T12:05:00Z"}'::jsonb)
ON CONFLICT (id) DO UPDATE SET
status = CASE
  WHEN public_collector_runs.status = 'COMPLETED'
    OR (public_collector_runs.status = 'FAILED' AND EXCLUDED.status = 'RUNNING')
    OR (public_collector_runs.source_id = 'ccgp'
      AND public_collector_runs.status = 'FAILED'
      AND (
        public_collector_runs.summary->>'outcome' IN ('RECOVERY_QUEUED', 'RECOVERY_ENQUEUE_UNCONFIRMED')
        OR public_collector_runs.summary->>'error_code' IN (
          'CCGP_HTTP_403', 'CCGP_HTTP_429', 'CCGP_SOURCE_RATE_LIMIT',
          'COLLECTOR_LOCAL_RECOVERY_ENQUEUE_UNCONFIRMED'
        )
      )
    )
  THEN public_collector_runs.status
  WHEN COALESCE(
    (NULLIF(public_collector_runs.summary->>'reported_at', '')::timestamptz
      <= (EXCLUDED.summary->>'reported_at')::timestamptz), TRUE
  )
  THEN EXCLUDED.status
  ELSE public_collector_runs.status
END,
completed_at = CASE
  WHEN public_collector_runs.status = 'COMPLETED'
    OR (public_collector_runs.status = 'FAILED' AND EXCLUDED.status = 'RUNNING')
    OR (public_collector_runs.source_id = 'ccgp'
      AND public_collector_runs.status = 'FAILED'
      AND (
        public_collector_runs.summary->>'outcome' IN ('RECOVERY_QUEUED', 'RECOVERY_ENQUEUE_UNCONFIRMED')
        OR public_collector_runs.summary->>'error_code' IN (
          'CCGP_HTTP_403', 'CCGP_HTTP_429', 'CCGP_SOURCE_RATE_LIMIT',
          'COLLECTOR_LOCAL_RECOVERY_ENQUEUE_UNCONFIRMED'
        )
      )
    )
  THEN public_collector_runs.completed_at
  WHEN COALESCE(
    (NULLIF(public_collector_runs.summary->>'reported_at', '')::timestamptz
      <= (EXCLUDED.summary->>'reported_at')::timestamptz), TRUE
  )
  THEN EXCLUDED.completed_at
  ELSE public_collector_runs.completed_at
END,
summary = CASE
  WHEN public_collector_runs.status = 'COMPLETED'
    OR (public_collector_runs.status = 'FAILED' AND EXCLUDED.status = 'RUNNING')
    OR (public_collector_runs.source_id = 'ccgp'
      AND public_collector_runs.status = 'FAILED'
      AND (
        public_collector_runs.summary->>'outcome' IN ('RECOVERY_QUEUED', 'RECOVERY_ENQUEUE_UNCONFIRMED')
        OR public_collector_runs.summary->>'error_code' IN (
          'CCGP_HTTP_403', 'CCGP_HTTP_429', 'CCGP_SOURCE_RATE_LIMIT',
          'COLLECTOR_LOCAL_RECOVERY_ENQUEUE_UNCONFIRMED'
        )
      )
    )
  THEN public_collector_runs.summary
  WHEN COALESCE(
    (NULLIF(public_collector_runs.summary->>'reported_at', '')::timestamptz
      <= (EXCLUDED.summary->>'reported_at')::timestamptz), TRUE
  )
  THEN EXCLUDED.summary
  ELSE public_collector_runs.summary
END;

DO $$
DECLARE
  r record;
BEGIN
  SELECT * INTO r FROM public_collector_runs WHERE id='prod:2026-11-29:ccgp';
  IF r.status IS DISTINCT FROM 'FAILED' OR r.completed_at IS DISTINCT FROM '2026-11-29T00:27:32Z'::timestamptz
     OR r.summary->>'error_code' IS DISTINCT FROM 'COLLECTOR_STAGE_BLOCKED'
     OR r.summary->>'reported_at' IS DISTINCT FROM '2026-11-29T00:27:32Z'
  THEN RAISE EXCEPTION 'T1_FAILED_GENERIC_CCGP_OVERWRITTEN'; END IF;

  SELECT * INTO r FROM public_collector_runs WHERE id='prod:2026-11-29:teda';
  IF r.status IS DISTINCT FROM 'FAILED' OR r.summary->>'error_code' IS DISTINCT FROM 'SOURCE_ERROR'
     OR r.summary->>'reported_at' IS DISTINCT FROM '2026-11-29T00:27:32Z'
  THEN RAISE EXCEPTION 'T2_OLDER_RUNNING_OVERWROTE_FAILED'; END IF;

  SELECT * INTO r FROM public_collector_runs WHERE id='prod:2026-11-29:tjmugh';
  IF r.status IS DISTINCT FROM 'COMPLETED' OR r.summary->>'attempt_count' IS DISTINCT FROM '2'
     OR r.summary->>'reported_at' <> '2026-12-01T12:01:00Z'
  THEN RAISE EXCEPTION 'T3_FAILED_TO_COMPLETED_BLOCKED'; END IF;

  SELECT * INTO r FROM public_collector_runs WHERE id='prod:2026-11-29:tjnothop';
  IF r.status IS DISTINCT FROM 'FAILED' OR r.summary->>'error_code' IS DISTINCT FROM 'RETRY_FAILED'
     OR r.summary->>'attempt_count' IS DISTINCT FROM '2'
  THEN RAISE EXCEPTION 'T4_FAILED_TO_NEWER_FAILED_BLOCKED'; END IF;

  SELECT * INTO r FROM public_collector_runs WHERE id='prod:2026-11-29:publish';
  IF r.status IS DISTINCT FROM 'COMPLETED' OR r.summary->>'outcome' IS DISTINCT FROM 'PUBLISHED'
     OR r.completed_at IS DISTINCT FROM '2026-11-29T00:29:30Z'::timestamptz
  THEN RAISE EXCEPTION 'T5_COMPLETED_WAS_OVERWRITTEN'; END IF;

  SELECT * INTO r FROM public_collector_runs WHERE id='prod:2026-11-28:ccgp';
  IF r.status IS DISTINCT FROM 'FAILED' OR r.summary->>'error_code' IS DISTINCT FROM 'CCGP_HTTP_429'
  THEN RAISE EXCEPTION 'T6_CCGP_SPECIAL_GUARD_CHANGED'; END IF;

  IF NOT EXISTS (SELECT 1 FROM public_collector_runs
      WHERE id='prod:2026-12-02:ccgp' AND status='RUNNING' AND source_id='ccgp')
  THEN RAISE EXCEPTION 'T7_NEW_DAILY_CCGP_INSERT_FAILED'; END IF;

  IF NOT EXISTS (SELECT 1 FROM public_collector_runs
      WHERE id='prod:2026-12-02:ccgp_recovery' AND status='RUNNING'
        AND source_id='ccgp_recovery')
  THEN RAISE EXCEPTION 'T8_INDEPENDENT_RECOVERY_INSERT_FAILED'; END IF;

  SELECT * INTO r FROM public_collector_runs WHERE id='prod:2026-11-29:ccgp_recovery';
  IF r.status IS DISTINCT FROM 'COMPLETED' OR r.summary->>'outcome' IS DISTINCT FROM 'LOCAL_RECOVERY_ISOLATED'
     OR r.summary->>'reported_at' IS DISTINCT FROM '2026-12-01T12:05:00Z'
  THEN RAISE EXCEPTION 'T9_RECOVERY_FAILED_TO_COMPLETED_BLOCKED'; END IF;

  IF (SELECT count(*) FROM public_collector_runs) <> 9
  THEN RAISE EXCEPTION 'T1_T9_ROW_COUNT_MISMATCH'; END IF;
END $$;

SELECT 'T1' AS test, status='FAILED' AND summary->>'error_code'='COLLECTOR_STAGE_BLOCKED' AS passed
FROM public_collector_runs WHERE id='prod:2026-11-29:ccgp'
UNION ALL SELECT 'T2', status='FAILED' FROM public_collector_runs WHERE id='prod:2026-11-29:teda'
UNION ALL SELECT 'T3', status='COMPLETED' FROM public_collector_runs WHERE id='prod:2026-11-29:tjmugh'
UNION ALL SELECT 'T4', status='FAILED' AND summary->>'error_code'='RETRY_FAILED' FROM public_collector_runs WHERE id='prod:2026-11-29:tjnothop'
UNION ALL SELECT 'T5', status='COMPLETED' FROM public_collector_runs WHERE id='prod:2026-11-29:publish'
UNION ALL SELECT 'T6', status='FAILED' AND summary->>'error_code'='CCGP_HTTP_429' FROM public_collector_runs WHERE id='prod:2026-11-28:ccgp'
UNION ALL SELECT 'T7', status='RUNNING' FROM public_collector_runs WHERE id='prod:2026-12-02:ccgp'
UNION ALL SELECT 'T8', status='RUNNING' FROM public_collector_runs WHERE id='prod:2026-12-02:ccgp_recovery'
UNION ALL SELECT 'T9', status='COMPLETED' FROM public_collector_runs WHERE id='prod:2026-11-29:ccgp_recovery';

ROLLBACK;
