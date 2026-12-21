from contextlib import contextmanager
from copy import deepcopy
import importlib
import json
from pathlib import Path
import sys
from types import ModuleType
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

WEB_ROOT = Path(__file__).resolve().parents[2]


@contextmanager
def collector_modules():
    fake_functions = ModuleType("vercel.functions")
    fake_functions.RuntimeCache = MagicMock()
    fake_queue = ModuleType("vercel.queue")
    class DuplicateIdempotencyKeyError(Exception):
        pass
    fake_queue.DuplicateIdempotencyKeyError = DuplicateIdempotencyKeyError
    fake_queue.send = AsyncMock()
    with patch.dict(sys.modules, {"vercel": ModuleType("vercel"),
                                  "vercel.functions": fake_functions,
                                  "vercel.queue": fake_queue}), patch.object(
                                      sys, "path", [str(WEB_ROOT), *sys.path]):
        yield importlib.import_module("collector_queue")


class DailyCollectorRecoveryTests(unittest.IsolatedAsyncioTestCase):
    async def test_source_restriction_never_schedules_next_stage_or_second_request(self):
        with collector_modules() as queue, patch.object(queue, "CCGP_LOCAL_READBACK_DELAYS", ()), patch.object(
            queue, "_active_cycle_matches", return_value=True
        ), patch.object(queue, "_release_active_cycle_if_owned") as release, patch.object(
            queue, "_enqueue_stage", new_callable=AsyncMock
        ) as enqueue, patch.object(
            queue.runtime, "run_stage", return_value=(
                503, {"error": "CCGP_UPSTREAM_ACCESS_RESTRICTED:HTTP_429"}
            )
        ) as run_stage:
            await queue.process_collector_payload({"schema_version": "0.1", "stage": "ccgp",
                                                  "cycle_id": "test-cycle",
                                                  "cycle_as_of": "2026-11-21T00:20:00+00:00"})
            run_stage.assert_called_once()
            release.assert_called_once_with("test-cycle")
            enqueue.assert_not_awaited()

    def test_blocked_source_does_not_write_or_publish_a_partial_snapshot(self):
        with collector_modules() as queue, patch.object(
            queue.runtime, "_cached_list", return_value=([], False)
        ), patch.object(queue.runtime, "_cache_set") as write, patch.object(
            queue.runtime, "discover_candidates"
        ) as discover:
            def restricted(**kwargs):
                kwargs["failures"].append({
                    "stage": "discovery_search", "diagnostic_code": "HTTP_429",
                })
                return []
            discover.side_effect = restricted
            with self.assertRaisesRegex(queue.runtime.CollectorStageBlocked,
                                        "CCGP_UPSTREAM_ACCESS_RESTRICTED:HTTP_429"):
                queue.runtime._run_ccgp(MagicMock(), {
                    "cycle_as_of": "2026-11-21T08:20:00+08:00",
                })
            discover.assert_called_once()
            write.assert_not_called()

    def test_detail_restriction_stops_before_second_detail_or_cache_write(self):
        from types import SimpleNamespace
        urls = ["https://www.ccgp.gov.cn/cggg/a", "https://www.ccgp.gov.cn/cggg/b"]
        candidates = [("公开招标", SimpleNamespace(detail_url=url, published_at="2026-11-21")) for url in urls]
        for response in (RuntimeError("CCGP_DETAIL_HTTP_429"), "<p>您的访问过于频繁</p>"):
            with self.subTest(response=response), collector_modules() as queue, patch.object(
                queue.runtime, "_cached_list", return_value=([], False)
            ), patch.object(queue.runtime, "_cache_set") as write, patch.object(
                queue.runtime, "discover_candidates", side_effect=[candidates, [], [], [], []]
            ), patch.object(queue.runtime.time, "sleep"), patch.object(
                queue.runtime, "fetch_ccgp_detail_html"
            ) as fetch:
                if isinstance(response, Exception):
                    fetch.side_effect = response
                else:
                    fetch.return_value = response
                with self.assertRaisesRegex(queue.runtime.CollectorStageBlocked,
                                            "CCGP_UPSTREAM_ACCESS_RESTRICTED:"):
                    queue.runtime._run_ccgp(MagicMock(), {
                        "cycle_as_of": "2026-11-21T08:20:00+08:00",
                    })
                fetch.assert_called_once()
                write.assert_not_called()

    def test_event_search_restriction_stops_batch_without_writing_events(self):
        from urllib.error import HTTPError
        with collector_modules() as queue, patch.object(
            queue.runtime, "_cached_list", return_value=([], False)
        ), patch.object(queue.runtime, "_cache_set") as write, patch(
            "sync_ccgp_query.fetch_search_page",
            side_effect=HTTPError("https://example.invalid/", 429, "", None, None),
        ) as fetch:
            cache = MagicMock()
            cache.get.return_value = ["TEST-01", "TEST-02"]
            with self.assertRaisesRegex(queue.runtime.CollectorStageBlocked,
                                        "CCGP_UPSTREAM_ACCESS_RESTRICTED:HTTP_429"):
                queue.runtime._run_event_batch(cache, {
                    "cycle_as_of": "2026-11-21T08:20:00+08:00",
                    "stages": {"ccgp": {"result": {
                        "start_date": "2026-11-19", "end_date": "2026-11-21",
                    }}},
                }, "event1")
            fetch.assert_called_once()
            write.assert_not_called()

    def test_durable_acknowledgement_accepts_zero_and_rejects_inexact_counts(self):
        with collector_modules() as queue:
            runtime = queue.runtime
            snapshot = {"snapshot_as_of": "2026-11-21T00:20:00+00:00",
                        "opportunity_pool": []}
            for actual in (0, None, False, "0", 1):
                with self.subTest(actual=actual), patch.dict(
                    "os.environ", {"VERIFIED_SNAPSHOT_PUBLISH_TOKEN": "test-only-token-" * 3, "VERCEL_ENV": "production"}
                ), patch.object(runtime, "urlopen") as open_url:
                    response = open_url.return_value.__enter__.return_value
                    response.status = 200
                    response.read.return_value = json.dumps({
                        "ok": True, "snapshot_as_of": snapshot["snapshot_as_of"],
                        "opportunity_pool_count": actual,
                    }).encode()
                    if type(actual) is int and actual == 0:
                        self.assertEqual(runtime._persist_verified_snapshot_durably(snapshot)
                                         ["opportunity_pool_count"], 0)
                    else:
                        with self.assertRaisesRegex(runtime.CollectorStageBlocked,
                                                    "DURABLE_SNAPSHOT_PUBLISH_POOL_MISMATCH"):
                            runtime._persist_verified_snapshot_durably(snapshot)

    def test_crashed_prior_day_can_restart_but_recent_or_current_cycle_is_protected(self):
        from datetime import datetime, timezone
        from importlib.util import module_from_spec, spec_from_file_location
        with collector_modules() as queue:
            spec = spec_from_file_location("collector_cron_test", WEB_ROOT / "api" / "collector-run.py")
            trigger = module_from_spec(spec)
            spec.loader.exec_module(trigger)
            now = datetime(2026, 11, 22, 0, 20, tzinfo=timezone.utc)
            for yesterday_started, active_date, allowed in (
                ("2026-11-21T00:25:00+00:00", "2026-11-21", True),
                ("2026-11-21T00:25:00+00:00", None, True),
                ("2026-11-22T00:10:00+00:00", "2026-11-21", False),
                ("2026-11-21T00:25:00+00:00", "2026-11-22", False),
                ("unknown", None, False),
            ):
                with self.subTest(started=yesterday_started, active_date=active_date):
                    data = {trigger.META_KEY: {"local_date": "2026-11-21", "stages": {
                        "event1": {"status": "RUNNING", "started_at": yesterday_started}
                    }}, trigger.ACTIVE_CYCLE_KEY: (
                        {"local_date": active_date, "cycle_id": f"prod:{active_date}"} if active_date else None
                    )}
                    cache = MagicMock()
                    cache.get.side_effect = data.get
                    cache.set.side_effect = lambda key, value, opts: data.__setitem__(key, value)
                    args = dict(cycle_id="prod:2026-11-22", now=now,
                                local_date="2026-11-22", source="test")
                    if allowed:
                        trigger._activate_cycle(cache, **args)
                        self.assertEqual(data[trigger.ACTIVE_CYCLE_KEY]["cycle_id"], "prod:2026-11-22")
                    else:
                        with self.assertRaises(trigger.CollectorStartConflict):
                            trigger._activate_cycle(cache, **args)
                        cache.set.assert_not_called()

    def test_late_prior_day_message_cannot_run_even_if_old_lease_still_matches(self):
        with collector_modules() as queue:
            result = queue.deep_message_lease_disposition(
                {"cycle_id": "prod:2026-11-21"}, {}, cycle_id="prod:2026-11-21",
                cycle_local_date="2026-11-21", current_local_date="2026-11-22")
            self.assertEqual(result, "EXPIRED_STALE")

    def test_event_batch_with_one_timeout_never_writes_partial_result(self):
        with collector_modules() as queue, patch.object(
            queue.runtime, "_cached_list", return_value=([], False)
        ), patch.object(queue.runtime, "_cache_set") as write, patch.object(
            queue.runtime, "scan_events"
        ) as scan:
            def partial(project, **kwargs):
                kwargs["failures"].append(
                    {"stage": "event_search", "project_number": project,
                     "diagnostic_code": "FETCH_TIMEOUT"}
                )
                return []
            scan.side_effect = partial
            cache = MagicMock()
            cache.get.return_value = ["TEST-01"]
            with self.assertRaisesRegex(queue.runtime.CollectorStageBlocked,
                                        "EVENT_WATCH_SEARCH_INCOMPLETE:TEST-01"):
                queue.runtime._run_event_batch(cache, {
                    "cycle_as_of": "2026-11-21T08:20:00+08:00",
                    "stages": {"ccgp": {"result": {
                        "start_date": "2026-11-19", "end_date": "2026-11-21",
                    }}},
                }, "event1")
            write.assert_not_called()

    def test_retry_reuses_successful_empty_search_and_only_reissues_failed_type(self):
        from urllib.parse import parse_qs, urlsplit
        with collector_modules() as queue, patch.object(
            queue.runtime, "_cached_list", return_value=([], False)
        ), patch.object(queue.runtime.time, "sleep"), patch(
            "sync_ccgp_query.fetch_search_page"
        ) as fetch:
            rt = queue.runtime
            data = {rt.CCGP_WATCH_KEY: ["TEST-01"]}
            cache = MagicMock()
            cache.get.side_effect = data.get
            cache.set.side_effect = lambda k, v, opts: data.__setitem__(k, json.loads(json.dumps(v)))
            def state(date):
                return {"cycle_as_of": f"{date}T08:20:00+08:00",
                        "stages": {"ccgp": {"result": {
                            "start_date": "2026-11-19", "end_date": date,
                        }}}}
            empty = '<ul class="vT-srch-result-list-bid"></ul>'
            fetch.side_effect = [empty, TimeoutError(), empty, empty, empty]
            with self.assertRaisesRegex(rt.CollectorStageBlocked, "EVENT_WATCH_SEARCH_INCOMPLETE"):
                rt._run_event_batch(cache, state("2026-11-21"), "event1")
            self.assertNotIn(rt.CCGP_EVENTS_KEY, data)
            self.assertEqual(fetch.call_count, 2)
            rt._run_event_batch(cache, state("2026-11-21"), "event1")
            self.assertEqual(fetch.call_count, 3)
            self.assertEqual(data[rt.CCGP_EVENTS_KEY], [])
            rt._run_event_batch(cache, state("2026-11-22"), "event1")
            self.assertEqual(fetch.call_count, 5)
            sent_types = [parse_qs(urlsplit(call.args[0]).query)["bidType"][0]
                          for call in fetch.call_args_list]
            # bidType codes corrected 2026-09-29 by live CCGP probing (see
        # ccgp_discovery.BID_TYPE_CODES): 更正公告=8, 终止公告=12. The previous
        # table (6/10 = 邀请招标/竞争性磋商) searched the wrong notice types.
        self.assertEqual(sent_types, ["8", "12", "12", "8", "12"])

    async def test_two_daily_cycles_keep_serving_old_snapshot_until_verified_publish(self):
        from datetime import datetime

        with collector_modules() as queue:
            rt = queue.runtime
            published_key = rt.PUBLISHED_RUNTIME_SNAPSHOT_KEY
            prior = {"snapshot_as_of": "2026-11-20T08:20:00+08:00", "opportunity_pool": []}
            data = {published_key: prior}
            cache = MagicMock()
            cache.get.side_effect = data.get
            cache.set.side_effect = lambda k, v, opts: data.__setitem__(k, json.loads(json.dumps(v)))
            cache.delete.side_effect = lambda k: data.pop(k, None)

            def seed_other_sources(_cache, _state, *_extra):
                for key in (rt.TJMUGH_RECORDS_KEY, rt.TJNOTHOP_RECORDS_KEY,
                            rt.TEDA_RECORDS_KEY, rt.TJFCH_RECORDS_KEY,
                            rt.TJZYEFY_INTENT_RECORDS_KEY,
                            *(rt._regional_records_key(m) for m in rt.REGIONAL_STAGE_MARKET_CODES.values())):
                    data[key] = []
                return {}

            def ack(request, timeout):
                snapshot = json.loads(request.data)
                return fake_response(snapshot)

            def fake_response(snapshot):
                obj = MagicMock()
                response = obj.__enter__.return_value
                response.status = 200
                response.read.return_value = json.dumps({
                    "ok": True, "snapshot_as_of": snapshot["snapshot_as_of"],
                    "opportunity_pool_count": len(snapshot["opportunity_pool"]),
                }).encode()
                return obj

            def message(day, stage):
                return {"schema_version": "0.1", "stage": stage,
                        "cycle_as_of": f"{day}T08:20:00+08:00", "cycle_id": f"prod:{day}"}

            def seed_ccgp(_cache, _state):
                data[rt.CCGP_WATCH_KEY] = ["TEST-01"]
                data[rt.CCGP_RECORDS_KEY] = []
                data[rt.CCGP_EVENTS_KEY] = []
                return {"start_date": "2026-11-19", "end_date": _state["local_date"]}

            class FixedDate(datetime):
                current = None
                @classmethod
                def now(cls, tz=None):
                    return cls.current if tz is None else cls.current.astimezone(tz)

            from contextlib import ExitStack
            with ExitStack() as st:
                for m in (queue, rt):
                    st.enter_context(patch.object(m, "RuntimeCache", return_value=cache))
                st.enter_context(patch.object(queue, "datetime", FixedDate))
                st.enter_context(patch.object(rt, "_run_ccgp", side_effect=seed_ccgp))
                for meth in ("_run_tjmugh", "_run_tjnothop", "_run_teda", "_run_tjfch", "_run_tjzyefy_intent", "_run_regional_market"):
                    st.enter_context(patch.object(rt, meth, side_effect=seed_other_sources))
                st.enter_context(patch.object(rt.time, "sleep"))
                st.enter_context(patch.dict("os.environ", {"VERIFIED_SNAPSHOT_PUBLISH_TOKEN": "isolated-test-only-" * 3, "VERCEL_ENV": "production"}))
                st.enter_context(patch.object(queue.incremental_runtime, "clear_incremental_pending"))
                st.enter_context(patch.object(queue, "_start_intraday_chain_after_deep", new_callable=AsyncMock))
                push = st.enter_context(patch.object(queue, "_enqueue_stage", new_callable=AsyncMock))
                durable = st.enter_context(patch.object(rt, "urlopen", side_effect=ack))
                empty = '<ul class="vT-srch-result-list-bid"></ul>'
                fetch = st.enter_context(patch("sync_ccgp_query.fetch_search_page",
                    side_effect=[empty, TimeoutError(), empty, empty, empty]))
                for day_index, day in enumerate(("2026-11-21", "2026-11-22")):
                    FixedDate.current = datetime.fromisoformat(day + "T00:20:00+00:00")
                    data[queue.ACTIVE_CYCLE_KEY] = {"cycle_id": f"prod:{day}", "local_date": day}
                    before = data[published_key]
                    for stage in queue.STAGE_ORDER:
                        if day_index == 0 and stage == "event1":
                            with self.assertRaisesRegex(RuntimeError, "EVENT_WATCH_SEARCH_INCOMPLETE"):
                                await queue.process_collector_payload(message(day, stage))
                            self.assertEqual(data[published_key], before)
                            self.assertEqual(durable.call_count, 0)
                            self.assertEqual(push.await_args.kwargs["stage"], "event1")
                        await queue.process_collector_payload(message(day, stage))
                    self.assertEqual(data[published_key]["snapshot_as_of"], f"{day}T08:20:00+08:00")
                    self.assertEqual(data[rt.META_KEY]["stages"]["publish"]["status"], "COMPLETED")
                    self.assertNotIn(queue.ACTIVE_CYCLE_KEY, data)
                self.assertEqual(durable.call_count, 2)
                self.assertEqual(fetch.call_count, 5)
                self.assertEqual(push.await_count, 2 * (len(queue.STAGE_ORDER) - 1))

    async def test_stale_failed_read_recovers_hospitals_and_verifies_publish(self):
        from collections import deque
        from contextlib import ExitStack
        from datetime import datetime

        day = "2026-11-29"
        as_of = datetime.fromisoformat(f"{day}T00:27:29+00:00")
        cycle = f"prod:{day}"
        with collector_modules() as queue:
            rt = queue.runtime
            prior = {"snapshot_as_of": "2026-11-28T08:27:29+08:00", "opportunity_pool": []}
            data = {rt.PUBLISHED_RUNTIME_SNAPSHOT_KEY: prior}
            cache = MagicMock()
            cache.get.side_effect = lambda k: deepcopy(data.get(k))
            cache.set.side_effect = lambda k, v, _opts: data.__setitem__(k, deepcopy(v))
            cache.delete.side_effect = lambda k: data.pop(k, None)
            data[queue.ACTIVE_CYCLE_KEY] = {"cycle_id": cycle, "local_date": day}
            stages = deque(["ccgp"])
            consumed = []
            local_reads = 0
            sleep_calls = []

            def fake_discovery(_cache, _state):
                data[rt.CCGP_RECORDS_KEY] = []
                data[rt.CCGP_EVENTS_KEY] = []
                raise rt.CollectorStageBlocked("CCGP_UPSTREAM_ACCESS_RESTRICTED:SOURCE_RATE_LIMIT")

            def isolate_cache_lag(original):
                def read(c):
                    nonlocal local_reads
                    value = original(c)
                    ccgp = value.get("stages", {}).get("ccgp", {})
                    if ccgp.get("status") == "FAILED" and local_reads < 2:
                        local_reads += 1
                        ccgp["status"] = "RUNNING"
                    return value
                return read

            async def sleep(delay):
                self.assertEqual(data[rt.PUBLISHED_RUNTIME_SNAPSHOT_KEY], prior)
                sleep_calls.append(delay)

            async def enqueue(*, stage, cycle_as_of, cycle_id):
                self.assertEqual(cycle_id, cycle)
                self.assertEqual(cycle_as_of, as_of)
                stages.append(stage)

            def seed_hospitals(_cache, _state):
                for k in (rt.TJMUGH_RECORDS_KEY, rt.TJNOTHOP_RECORDS_KEY,
                          rt.TEDA_RECORDS_KEY, rt.TJFCH_RECORDS_KEY,
                          rt.TJZYEFY_INTENT_RECORDS_KEY):
                    data[k] = []
                return {}

            def acknowledge_persistence(request, timeout):
                snapshot = json.loads(request.data)
                obj = MagicMock()
                response = obj.__enter__.return_value
                response.status = 200
                response.read.return_value = json.dumps({
                    "ok": True, "snapshot_as_of": snapshot["snapshot_as_of"],
                    "opportunity_pool_count": len(snapshot["opportunity_pool"]),
                }).encode()
                return obj

            with ExitStack() as ctx:
                for module in (rt, queue):
                    ctx.enter_context(patch.object(module, "RuntimeCache", return_value=cache))
                dt = ctx.enter_context(patch.object(queue, "datetime", wraps=datetime))
                dt.now.return_value = as_of
                ctx.enter_context(patch("asyncio.sleep", side_effect=sleep))
                ctx.enter_context(patch.object(queue, "_enqueue_stage", side_effect=enqueue))
                ctx.enter_context(patch.object(rt, "load_status", side_effect=isolate_cache_lag(rt.load_status)))
                ccgp = ctx.enter_context(patch.object(rt, "_run_ccgp", side_effect=fake_discovery))
                for m in ("_run_tjmugh", "_run_tjnothop", "_run_teda", "_run_tjfch", "_run_tjzyefy_intent"):
                    ctx.enter_context(patch.object(rt, m, side_effect=seed_hospitals))
                ctx.enter_context(patch.object(queue.incremental_runtime, "clear_incremental_pending"))
                ctx.enter_context(patch.object(queue, "_start_intraday_chain_after_deep", new_callable=AsyncMock))
                ctx.enter_context(patch.dict("os.environ", {"VERIFIED_SNAPSHOT_PUBLISH_TOKEN": "isolated-test-only-" * 3,
                                                               "VERCEL_ENV": "production"}))
                regional = ctx.enter_context(patch.object(rt, "_run_regional_market"))
                publish = ctx.enter_context(patch.object(rt, "urlopen", side_effect=acknowledge_persistence))
                while stages:
                    stage = stages.popleft()
                    consumed.append(stage)
                    if stage != "publish":
                        self.assertEqual(data[rt.PUBLISHED_RUNTIME_SNAPSHOT_KEY], prior)
                    await queue.process_collector_payload({
                        "schema_version": "0.1", "stage": stage, "cycle_as_of": as_of.isoformat(),
                        "cycle_id": cycle,
                    })
                ccgp.assert_called_once()
                publish.assert_called_once()
                self.assertEqual(sleep_calls, [0.25, 0.75])
                self.assertEqual(consumed, ["ccgp", *queue.STAGE_ORDER[queue.STAGE_ORDER.index("tjmugh"):]])
                regional.assert_not_called()
                state = data[rt.META_KEY]["stages"]
                self.assertEqual(state["ccgp"]["status"], "SKIPPED")
                self.assertEqual(state["ccgp"]["result"]["new_verified_record_count"], 0)
                self.assertEqual(state["publish"]["status"], "COMPLETED")
                self.assertTrue(state["publish"]["result"]["durable_snapshot_persisted"])
                self.assertNotEqual(data[rt.PUBLISHED_RUNTIME_SNAPSHOT_KEY], prior)

    async def test_unavailable_ccgp_moves_to_independent_official_hospital(self):
        with collector_modules() as queue, patch.object(
            queue, "_active_cycle_matches", return_value=True
        ), patch.object(queue, "_release_active_cycle_if_owned") as release, patch.object(
            queue, "_enqueue_stage", new_callable=AsyncMock
        ) as enqueue, patch.object(
            queue.runtime, "quarantine_unavailable_source", return_value=True
        ) as quarantined, patch.object(
            queue.runtime, "run_stage",
            return_value=(503, {"error": "CCGP_PUBLISH_GATE:ALL_DISCOVERY_QUERIES_FAILED"})
        ):
            await queue.process_collector_payload({
                "schema_version": "0.1", "stage": "ccgp", "cycle_id": "test-cycle",
                "cycle_as_of": "2026-11-21T00:20:00+00:00",
            })
            quarantined.assert_called_once_with(
                stage="ccgp", local_date="2026-11-21",
                error="CCGP_PUBLISH_GATE:ALL_DISCOVERY_QUERIES_FAILED",
            )
            enqueue.assert_awaited_once()
            self.assertEqual(enqueue.await_args.kwargs["stage"], "tjmugh")
            release.assert_not_called()

    def test_unavailable_source_quarantine_preserves_failure_provenance(self):
        with collector_modules() as queue:
            rt = queue.runtime
            state = {"local_date": "2026-11-21", "stages": {
                "ccgp": {"status": "FAILED", "attempt_count": 2,
                         "error_message": "CCGP_PUBLISH_GATE:ALL_DISCOVERY_QUERIES_FAILED"},
            }}
            cache = MagicMock()
            with patch.object(rt, "RuntimeCache", return_value=cache), patch.object(
                rt, "load_status", return_value=state
            ), patch.object(rt, "_carry_forward_verified", return_value=65), patch.object(
                rt, "_write_status"
            ) as saved:
                self.assertFalse(rt.quarantine_unavailable_source(
                    stage="ccgp", local_date="2026-11-21",
                    error="CCGP_DETAIL_PARSE_INVALID",
                ))
                saved.assert_not_called()
                self.assertTrue(rt.quarantine_unavailable_source(
                    stage="ccgp", local_date="2026-11-21",
                    error="CCGP_PUBLISH_GATE:ALL_DISCOVERY_QUERIES_FAILED",
                ))
                saved.assert_called_once()
                self.assertEqual(state["stages"]["ccgp"]["status"], "SKIPPED")
                self.assertEqual(state["stages"]["ccgp"]["error_code"], "SOURCE_UNAVAILABLE")
                self.assertEqual(state["stages"]["ccgp"]["result"]["new_verified_record_count"], 0)
                self.assertEqual(state["stages"]["ccgp"]["result"]["verified_carryover_count"], 65)
                for stage in ("event1", "event2", "event3", "event4", "event5", "event6"):
                    self.assertEqual(state["stages"][stage]["status"], "SKIPPED")

    def test_publish_never_relabels_carryover_only_as_fresh_scan(self):
        with collector_modules() as queue:
            rt = queue.runtime
            cache = MagicMock()
            cache.get.return_value = []
            state = {"cycle_as_of": "2026-11-21T08:20:00+08:00",
                     "stages": {"ccgp": {"status": "SKIPPED", "result": {}},
                                "tjmugh": {"status": "SKIPPED", "result": {}},
                                "tjnothop": {"status": "SKIPPED", "result": {}},
                                "teda": {"status": "SKIPPED", "result": {}},
                                "tjfch": {"status": "SKIPPED", "result": {}}}}
            with patch.object(rt, "build_public_snapshot") as build, patch.object(
                rt, "_persist_verified_snapshot_durably"
            ) as durable:
                with self.assertRaisesRegex(rt.CollectorStageBlocked,
                                            "COLLECTOR_NO_SUCCESSFUL_OFFICIAL_SOURCE_TODAY"):
                    rt._run_publish(cache, state)
                build.assert_not_called()
                durable.assert_not_called()

    async def test_synthetic_skipped_regional_stages_keep_queue_moving(self):
        with collector_modules() as queue, patch.object(
            queue, "_active_cycle_matches", return_value=True
        ), patch.object(queue, "_enqueue_stage", new_callable=AsyncMock) as enqueue, patch.object(
            queue.runtime, "run_stage", return_value=(
                200, {"action": "SKIPPED_SOURCE_UNAVAILABLE", "stage": "regional_bj"}
            )
        ):
            await queue.process_collector_payload({
                "schema_version": "0.1", "stage": "regional_bj",
                "cycle_id": "test-cycle",
                "cycle_as_of": "2026-11-21T00:20:00+00:00",
            })
            self.assertEqual(enqueue.await_args.kwargs["stage"], "regional_bj_fallback")

    async def test_source_restriction_retries_only_local_quarantine_not_upstream(self):
        with collector_modules() as queue, patch.object(
            queue, "_active_cycle_matches", return_value=True
        ), patch.object(queue.asyncio, "sleep", new_callable=AsyncMock) as sleep, patch.object(
            queue, "_release_active_cycle_if_owned"
        ) as release, patch.object(queue, "_enqueue_stage", new_callable=AsyncMock) as enqueue, patch.object(
            queue.runtime, "quarantine_unavailable_source", side_effect=[False, True]
        ) as quarantine, patch.object(
            queue.runtime, "run_stage", return_value=(
                503, {"error": "CCGP_UPSTREAM_ACCESS_RESTRICTED:HTTP_429"}
            )
        ) as run_stage:
            await queue.process_collector_payload({
                "schema_version": "0.1", "stage": "ccgp",
                "cycle_id": "test-cycle",
                "cycle_as_of": "2026-11-21T00:20:00+00:00",
            })
            self.assertEqual(quarantine.call_count, 2)
            sleep.assert_awaited_once_with(0.25)
            run_stage.assert_called_once()
            release.assert_not_called()
            enqueue.assert_awaited_once()
            self.assertEqual(enqueue.await_args.kwargs["stage"], "tjmugh")

    async def test_delayed_quarantine_does_not_mutate_a_superseded_cycle(self):
        with collector_modules() as queue, patch.object(
            queue, "_active_cycle_matches", side_effect=[True, False]
        ), patch("asyncio.sleep", new_callable=AsyncMock), patch.object(
            queue, "_release_active_cycle_if_owned"
        ) as release, patch.object(queue, "_enqueue_stage", new_callable=AsyncMock) as enqueue, patch.object(
            queue.runtime, "quarantine_unavailable_source", return_value=False
        ) as quarantine, patch.object(queue.runtime, "run_stage", return_value=(
            503, {"error": "CCGP_UPSTREAM_ACCESS_RESTRICTED:SOURCE_RATE_LIMIT"}
        )) as run_stage:
            await queue.process_collector_payload({
                "schema_version": "0.1", "stage": "ccgp", "cycle_id": "test-cycle",
                "cycle_as_of": "2026-11-29T00:27:29+00:00",
            })
            run_stage.assert_called_once()
            quarantine.assert_called_once()
            release.assert_not_called()
            enqueue.assert_not_awaited()

    async def test_unconfirmed_rate_limit_never_reprobes_and_records_failure(self):
        for stage in ("ccgp", "event2"):
            with self.subTest(stage=stage):
                with collector_modules() as queue, patch.object(
                    queue, "_active_cycle_matches", return_value=True
                ), patch.object(
                    queue, "_release_active_cycle_if_owned"
                ) as release, patch.object(
                    queue, "_enqueue_stage", new_callable=AsyncMock
                ) as enqueue, patch.object(
                    queue.runtime, "quarantine_unavailable_source", return_value=False
                ) as quarantine, patch.object(
                    queue.runtime, "run_stage", return_value=(
                        503, {"error": "CCGP_UPSTREAM_ACCESS_RESTRICTED:SOURCE_RATE_LIMIT"}
                    )
                ) as run_stage, patch("builtins.print") as log, patch.object(
                    queue.asyncio, "sleep", new_callable=AsyncMock
                ) as sleep:
                    await queue.process_collector_payload({
                        "schema_version": "0.1", "stage": stage,
                        "cycle_id": "test-cycle",
                        "cycle_as_of": "2026-11-21T00:20:00+00:00",
                    })
                    self.assertEqual(quarantine.call_count, 4)
                    self.assertEqual([x.args[0] for x in sleep.await_args_list], [0.25, 0.75, 2.0])
                    run_stage.assert_called_once()
                    release.assert_called_once_with("test-cycle")
                    enqueue.assert_not_awaited()
                    log.assert_called_once_with(
                        f"COLLECTOR_QUARANTINE_UNCONFIRMED:{stage}", flush=True
                    )

    async def test_exhausted_ccgp_recovery_schedules_hospital_without_refetch(self):
        with collector_modules() as queue:
            day = "2026-11-21"
            data = {queue.META_KEY: {"local_date": day, "stages": {
                "ccgp": {"status": "FAILED", "attempt_count": 2,
                         "error_message": "CCGP_PUBLISH_GATE:ALL_DISCOVERY_QUERIES_FAILED"}
            }}}
            cache = MagicMock()
            cache.get.side_effect = data.get
            def quarantine(**kwargs):
                st = data[queue.META_KEY]["stages"]
                st["ccgp"] = {"status": "SKIPPED", "result": {"source_status": "UNAVAILABLE"}}
                for i in range(1, 7):
                    st[f"event{i}"] = {"status": "SKIPPED"}
                return True
            with patch.object(queue, "RuntimeCache", return_value=cache), patch.object(
                queue, "_active_cycle_matches", return_value=True
            ), patch.object(queue.runtime, "quarantine_unavailable_source",
                           side_effect=quarantine) as approved, patch.object(
                queue.runtime, "run_stage"
            ) as fetch, patch.object(
                queue, "_enqueue_stage", new_callable=AsyncMock
            ) as enqueue:
                payload = {"schema_version": "0.1", "stage": "ccgp",
                           "cycle_id": "prod:2026-11-21:hospital-recovery-v1",
                           "cycle_as_of": "2026-11-21T12:30:00+00:00",
                           "recovery_mode": "CCGP_UNAVAILABLE_HOSPITAL_CONTINUATION"}
                await queue.process_collector_payload(payload)
                self.assertEqual(enqueue.await_args.kwargs["stage"], "tjmugh")
                approved.assert_called_once()
                fetch.assert_not_called()
                data[queue.META_KEY]["stages"]["tjmugh"] = {"status": "RUNNING"}
                await queue.process_collector_payload(payload)
                self.assertEqual(enqueue.await_count, 1)

    async def test_hospital_resume_rejects_non_source_failure(self):
        with collector_modules() as queue:
            data = {"local_date": "2026-11-21", "stages": {
                "ccgp": {"status": "FAILED", "attempt_count": 2,
                         "error_message": "CCGP_DETAIL_PARSE_INVALID"}
            }}
            cache = MagicMock()
            cache.get.return_value = data
            with patch.object(queue, "RuntimeCache", return_value=cache), patch.object(
                queue, "_active_cycle_matches", return_value=True
            ), patch.object(queue.runtime, "quarantine_unavailable_source") as quarantine, patch.object(
                queue.runtime, "run_stage"
            ) as fetch, patch.object(queue, "_enqueue_stage", new_callable=AsyncMock) as enqueue:
                with self.assertRaisesRegex(RuntimeError, "COLLECTOR_HOSPITAL_RECOVERY_UNSAFE_CCGP_STATE"):
                    await queue.process_collector_payload({
                        "schema_version": "0.1", "stage": "ccgp",
                        "cycle_id": "prod:2026-11-21:hospital-recovery-v1",
                        "cycle_as_of": "2026-11-21T12:30:00+00:00",
                        "recovery_mode": "CCGP_UNAVAILABLE_HOSPITAL_CONTINUATION",
                    })
                quarantine.assert_not_called()
                fetch.assert_not_called()
                enqueue.assert_not_awaited()

    async def test_authenticated_trigger_selects_unique_same_day_resume_id(self):
        from datetime import datetime, timezone
        from importlib.util import module_from_spec, spec_from_file_location
        with collector_modules():
            spec = spec_from_file_location("hospital_resume_trigger", WEB_ROOT / "api" / "collector-run.py")
            trigger = module_from_spec(spec)
            spec.loader.exec_module(trigger)
            class Clock(datetime):
                @classmethod
                def now(cls, tz=None):
                    fixed = datetime(2026, 11, 21, 12, 30, tzinfo=timezone.utc)
                    return fixed if tz is None else fixed.astimezone(tz)
            data = {trigger.META_KEY: {"local_date": "2026-11-21", "stages": {
                "ccgp": {"status": "FAILED", "attempt_count": 2,
                         "error_message": "CCGP_PUBLISH_GATE:ALL_DISCOVERY_QUERIES_FAILED"}
            }}}
            cache = MagicMock()
            cache.get.side_effect = data.get
            cache.set.side_effect = lambda k, v, opts: data.__setitem__(k, v)
            with patch.object(trigger, "RuntimeCache", return_value=cache), patch.object(
                trigger, "datetime", Clock
            ), patch.object(trigger, "send", new_callable=AsyncMock) as send:
                send.return_value = "synthetic-recovery-message"
                result = await trigger._enqueue_start("VERCEL_CRON")
                self.assertEqual(result[2], "prod:2026-11-21:hospital-recovery-v1")
                self.assertEqual(send.await_args.args[1]["recovery_mode"],
                                 "CCGP_UNAVAILABLE_HOSPITAL_CONTINUATION")
                self.assertEqual(data[trigger.ACTIVE_CYCLE_KEY]["cycle_id"], result[2])

    async def test_unstarted_same_day_lease_requeues_only_existing_idempotency_key(self):
        # If the initial Queue send errored after a lease write, a later
        # authenticated invocation must recover without creating a new cycle.
        from datetime import datetime, timezone
        from importlib.util import module_from_spec, spec_from_file_location
        with collector_modules():
            spec = spec_from_file_location("collector_requeue_test", WEB_ROOT / "api" / "collector-run.py")
            trigger = module_from_spec(spec)
            spec.loader.exec_module(trigger)
            class Clock(datetime):
                @classmethod
                def now(cls, tz=None):
                    fixed = datetime(2026, 11, 27, 0, 55, tzinfo=timezone.utc)
                    return fixed if tz is None else fixed.astimezone(tz)
            date = "2026-11-27"
            lease = {"cycle_id": f"prod:{date}", "local_date": date}
            cache = MagicMock()
            cache.get.side_effect = lambda key: (
                lease if key == trigger.ACTIVE_CYCLE_KEY else None
            )
            with patch.object(trigger, "RuntimeCache", return_value=cache), patch.object(
                trigger, "datetime", Clock
            ), patch.object(trigger, "_activate_cycle") as activate, patch.object(
                trigger, "send", new_callable=AsyncMock
            ) as send:
                send.return_value = "existing-or-new-idempotent-message"
                message_id, local_date, cycle_id, _delay = await trigger._enqueue_start("VERCEL_CRON")
                self.assertEqual(message_id, "existing-or-new-idempotent-message")
                self.assertEqual(local_date, date)
                self.assertEqual(cycle_id, f"prod:{date}")
                self.assertEqual(
                    send.await_args.kwargs["idempotency_key"],
                    f"{trigger.QUEUE_TOPIC_NAME}:prod:{date}:ccgp",
                )
                activate.assert_not_called()

    async def test_same_day_lease_with_started_source_blocks_requeue(self):
        from datetime import datetime, timezone
        from importlib.util import module_from_spec, spec_from_file_location
        with collector_modules():
            spec = spec_from_file_location("collector_requeue_block_test", WEB_ROOT / "api" / "collector-run.py")
            trigger = module_from_spec(spec)
            spec.loader.exec_module(trigger)
            class Clock(datetime):
                @classmethod
                def now(cls, tz=None):
                    fixed = datetime(2026, 11, 27, 0, 55, tzinfo=timezone.utc)
                    return fixed if tz is None else fixed.astimezone(tz)
            date = "2026-11-27"
            state = {"local_date": date, "stages": {"ccgp": {
                "status": "FAILED", "attempt_count": 1,
            }}}
            data = {trigger.ACTIVE_CYCLE_KEY: {"cycle_id": f"prod:{date}", "local_date": date},
                    trigger.META_KEY: state}
            cache = MagicMock()
            cache.get.side_effect = data.get
            with patch.object(trigger, "RuntimeCache", return_value=cache), patch.object(
                trigger, "datetime", Clock
            ), patch.object(trigger, "send", new_callable=AsyncMock) as send:
                with self.assertRaisesRegex(trigger.CollectorStartConflict, "COLLECTOR_CYCLE_ALREADY_RUNNING"):
                    await trigger._enqueue_start("VERCEL_CRON")
                send.assert_not_awaited()

    async def test_stage_returns_terminal_audit_outcome_without_runtime_cache_readback(self):
        with collector_modules() as queue, patch.object(
            queue, "_active_cycle_matches", return_value=True
        ), patch.object(
            queue.runtime, "run_stage",
            return_value=(200, {
                "action": "SKIPPED_SOURCE_UNAVAILABLE",
                "attempt_count": 1,
                "result": {"new_verified_record_count": 0},
            }),
        ), patch.object(
            queue, "_enqueue_stage", new_callable=AsyncMock
        ) as enqueue:
            result = await queue.process_collector_payload({
                "schema_version": "0.1",
                "stage": "teda",
                "cycle_id": "prod:2026-12-01",
                "cycle_as_of": "2026-12-01T00:27:29+00:00",
            })
            self.assertEqual(result["audit_status"], "COMPLETED")
            self.assertEqual(result["audit_outcome"], "SKIPPED")
            self.assertEqual(result["audit_error_code"], "SOURCE_UNAVAILABLE")
            self.assertEqual(result["audit_attempt_count"], 1)
            self.assertEqual(result["audit_new_verified_record_count"], 0)
            self.assertEqual(enqueue.await_args.kwargs["stage"], "tjfch")

    async def test_stale_delivery_returns_terminal_ignored_audit_outcome(self):
        with collector_modules() as queue, patch.object(
            queue, "_active_cycle_matches", return_value=False
        ), patch.object(queue.runtime, "run_stage") as run_stage:
            result = await queue.process_collector_payload({
                "schema_version": "0.1",
                "stage": "teda",
                "cycle_id": "prod:2026-11-30",
                "cycle_as_of": "2026-11-30T00:27:29+00:00",
            })
            self.assertEqual(result["audit_status"], "COMPLETED")
            self.assertEqual(result["audit_outcome"], "STALE_CYCLE_IGNORED")
            run_stage.assert_not_called()

    async def test_first_explicit_ccgp_restriction_schedules_one_local_recovery(self):
        with collector_modules() as queue, patch.object(
            queue, "_active_cycle_matches", return_value=True
        ), patch.object(queue, "RuntimeCache", return_value=MagicMock()), patch.object(
            queue.runtime, "load_status", return_value={}
        ), patch.object(queue.runtime, "run_stage", return_value=(503, {
            "error": "CCGP_UPSTREAM_ACCESS_RESTRICTED:HTTP_429",
            "attempt_count": 1,
        })) as run, patch.object(
            queue.runtime, "quarantine_unavailable_source", return_value=False
        ), patch.object(queue.asyncio, "sleep", new_callable=AsyncMock), patch.object(
            queue, "send", new_callable=AsyncMock
        ) as send, patch.object(queue, "_release_active_cycle_if_owned") as release, patch.object(
            queue, "_enqueue_stage", new_callable=AsyncMock
        ) as hospital:
            result = await queue.process_collector_payload({
                "schema_version": "0.1", "stage": "ccgp",
                "cycle_id": "prod:2026-11-29",
                "cycle_as_of": "2026-11-29T00:27:29+00:00",
            })
            run.assert_called_once()
            send.assert_awaited_once()
            self.assertEqual(send.await_args.args[1]["recovery_mode"], queue.CCGP_LOCAL_RECOVERY_MODE)
            self.assertEqual(send.await_args.args[1]["restriction"], "HTTP_429")
            self.assertEqual(send.await_args.kwargs["delay"], 20)
            self.assertTrue(send.await_args.kwargs["idempotency_key"].endswith(":ccgp-local-recovery-v1"))
            self.assertEqual(result["audit_status"], "FAILED")
            self.assertEqual(result["audit_outcome"], "RECOVERY_QUEUED")
            self.assertEqual(result["audit_error_code"], "CCGP_HTTP_429")
            release.assert_not_called()
            hospital.assert_not_awaited()

    async def test_local_recovery_isolates_and_resumes_without_any_upstream_probe(self):
        from datetime import datetime
        from copy import deepcopy
        day = "2026-11-29"
        as_of = "2026-11-29T00:27:29+00:00"
        with collector_modules() as queue:
            error = "CCGP_UPSTREAM_ACCESS_RESTRICTED:SOURCE_RATE_LIMIT"
            state = {"local_date": day, "cycle_as_of": as_of, "stages": {
                "ccgp": {"status": "FAILED", "attempt_count": 1, "error_message": error}
            }}
            cache = MagicMock()
            def isolate(**kwargs):
                self.assertEqual(kwargs["error"], error)
                state["stages"]["ccgp"].update(
                    status="SKIPPED", result={"source_status": "UNAVAILABLE"},
                )
                for i in range(1, 7):
                    state["stages"][f"event{i}"] = {"status": "SKIPPED"}
                return True
            with patch.object(queue, "RuntimeCache", return_value=cache), patch.object(
                queue, "_active_cycle_matches", return_value=True
            ), patch.object(queue.runtime, "load_status", side_effect=lambda _cache: deepcopy(state)), patch.object(
                queue.runtime, "quarantine_unavailable_source", side_effect=isolate
            ) as quarantine, patch.object(queue.runtime, "run_stage") as upstream, patch.object(
                queue, "_enqueue_stage", new_callable=AsyncMock
            ) as next_stage, patch.object(queue, "_release_active_cycle_if_owned") as release:
                payload = {"schema_version": "0.1", "stage": "ccgp", "cycle_id": f"prod:{day}",
                           "cycle_as_of": as_of, "recovery_mode": queue.CCGP_LOCAL_RECOVERY_MODE,
                           "restriction": "SOURCE_RATE_LIMIT"}
                result = await queue.process_collector_payload(payload)
                self.assertEqual(result["audit_outcome"], "LOCAL_RECOVERY_ISOLATED")
                self.assertEqual(result["audit_new_verified_record_count"], 0)
                self.assertEqual(next_stage.await_args.kwargs["stage"], "tjmugh")
                quarantine.assert_called_once()
                upstream.assert_not_called()
                release.assert_not_called()
                # Once the independent hospital has started, a duplicate
                # recovery delivery must not enqueue it again.
                state["stages"]["tjmugh"] = {"status": "RUNNING"}
                result = await queue.process_collector_payload(payload)
                self.assertEqual(next_stage.await_count, 1)
                quarantine.assert_called_once()
                upstream.assert_not_called()

    async def test_local_recovery_exhaustion_and_unknown_restriction_fail_closed(self):
        with collector_modules() as queue, patch.object(
            queue, "_active_cycle_matches", return_value=True
        ), patch.object(queue, "RuntimeCache", return_value=MagicMock()), patch.object(
            queue.runtime, "load_status", return_value={}
        ), patch.object(queue.runtime, "quarantine_unavailable_source") as quarantine, patch.object(
            queue.runtime, "run_stage"
        ) as upstream, patch.object(queue, "_enqueue_stage", new_callable=AsyncMock) as next_stage, patch.object(
            queue.asyncio, "sleep", new_callable=AsyncMock
        ) as sleep, patch.object(queue, "_release_active_cycle_if_owned") as release:
            payload = {"schema_version": "0.1", "stage": "ccgp", "cycle_id": "prod:2026-11-29",
                       "cycle_as_of": "2026-11-29T00:27:29+00:00",
                       "recovery_mode": queue.CCGP_LOCAL_RECOVERY_MODE, "restriction": "HTTP_403"}
            result = await queue.process_collector_payload(payload)
            self.assertEqual(result["audit_status"], "FAILED")
            self.assertEqual(result["audit_outcome"], "LOCAL_RECOVERY_UNCONFIRMED")
            self.assertEqual([call.args[0] for call in sleep.await_args_list], [0.25, 0.75, 2.0])
            release.assert_not_called()
            with self.assertRaisesRegex(RuntimeError, "COLLECTOR_LOCAL_RECOVERY_PAYLOAD_REJECTED"):
                await queue.process_collector_payload({**payload, "restriction": "PARSER_ERROR"})
            quarantine.assert_not_called()
            upstream.assert_not_called()
            next_stage.assert_not_awaited()

    async def test_original_ccgp_redelivery_uses_recovery_not_another_probe(self):
        with collector_modules() as queue:
            as_of = "2026-11-29T00:27:29+00:00"
            state = {"local_date": "2026-11-29", "cycle_as_of": as_of, "stages": {
                "ccgp": {"status": "FAILED", "attempt_count": 1,
                         "error_message": "CCGP_UPSTREAM_ACCESS_RESTRICTED:HTTP_403"}
            }}
            with patch.object(queue, "_active_cycle_matches", return_value=True), patch.object(
                queue, "RuntimeCache", return_value=MagicMock()
            ), patch.object(queue.runtime, "load_status", return_value=state), patch.object(
                queue.runtime, "run_stage"
            ) as upstream, patch.object(queue, "send", new_callable=AsyncMock) as send:
                payload = {"schema_version": "0.1", "stage": "ccgp",
                           "cycle_id": "prod:2026-11-29", "cycle_as_of": as_of}
                first = await queue.process_collector_payload(payload)
                second = await queue.process_collector_payload(payload)
                self.assertEqual(first["audit_status"], "FAILED")
                self.assertEqual(second["audit_status"], "FAILED")
                upstream.assert_not_called()
                self.assertEqual(send.await_args_list[0].kwargs["idempotency_key"],
                                 send.await_args_list[1].kwargs["idempotency_key"])
                # Unknown in-flight prior outcome is not permission to refetch.
                state["stages"]["ccgp"]["status"] = "RUNNING"
                result = await queue.process_collector_payload(payload)
                self.assertEqual(result["audit_outcome"], "PRIOR_ATTEMPT_UNCONFIRMED")
                upstream.assert_not_called()
                self.assertEqual(send.await_count, 2)

    async def test_first_restriction_local_recovery_hospitals_and_publish_end_to_end(self):
        from copy import deepcopy
        from datetime import datetime

        day = "2026-11-29"
        as_of = "2026-11-29T00:27:29+00:00"
        cycle_id = f"prod:{day}"
        expected_error = "CCGP_UPSTREAM_ACCESS_RESTRICTED:HTTP_429"
        state = {"local_date": day, "cycle_as_of": as_of, "stages": {}}
        stage_queue = []
        executed = []
        published = {}
        with collector_modules() as queue:
            def run_stage(stage, *, now=None):
                executed.append(stage)
                if stage == "ccgp":
                    self.assertEqual(len([item for item in executed if item == "ccgp"]), 1)
                    state["stages"]["ccgp"] = {
                        "status": "FAILED", "attempt_count": 1,
                        "error_message": expected_error,
                    }
                    return 503, {"error": expected_error, "attempt_count": 1}
                result = {"new_verified_record_count": 0}
                if stage == "publish":
                    result["durable_snapshot_persisted"] = True
                    published["snapshot"] = {"cycle_id": cycle_id, **result}
                state["stages"][stage] = {
                    "status": "COMPLETED", "attempt_count": 1, "result": result,
                }
                return 200, {
                    "action": "COMPLETED", "stage": stage,
                    "attempt_count": 1, "result": result,
                }

            quarantine_calls = 0
            def quarantine(*, stage, local_date, error):
                nonlocal quarantine_calls
                quarantine_calls += 1
                self.assertEqual(stage, "ccgp")
                self.assertEqual(local_date, day)
                self.assertEqual(error, expected_error)
                if quarantine_calls < 5:
                    return False
                state["stages"]["ccgp"].update({
                    "status": "SKIPPED",
                    "result": {"source_status": "UNAVAILABLE", "new_verified_record_count": 0},
                })
                for index in range(1, 7):
                    state["stages"][f"event{index}"] = {"status": "SKIPPED"}
                return True

            async def enqueue_stage(*, stage, cycle_as_of, cycle_id):
                self.assertEqual(cycle_id, cycle_id_expected)
                self.assertEqual(cycle_as_of.isoformat(), as_of)
                stage_queue.append(stage)
                return f"synthetic-{stage}"

            cycle_id_expected = cycle_id
            with patch.object(queue, "RuntimeCache", return_value=MagicMock()), \
                 patch.object(queue, "_active_cycle_matches", return_value=True), \
                 patch.object(queue.runtime, "load_status", side_effect=lambda _cache: deepcopy(state)), \
                 patch.object(queue.runtime, "run_stage", side_effect=run_stage) as run, \
                 patch.object(queue.runtime, "quarantine_unavailable_source", side_effect=quarantine) as isolate, \
                 patch.object(queue.asyncio, "sleep", new_callable=AsyncMock) as sleep, \
                 patch.object(queue, "send", new_callable=AsyncMock) as send, \
                 patch.object(queue, "_enqueue_stage", side_effect=enqueue_stage) as enqueue, \
                 patch.object(queue.incremental_runtime, "clear_incremental_pending") as clear_pending, \
                 patch.object(queue, "_start_intraday_chain_after_deep", new_callable=AsyncMock) as intraday, \
                 patch.object(queue, "_release_active_cycle_if_owned") as release:
                first = await queue.process_collector_payload({
                    "schema_version": "0.1", "stage": "ccgp",
                    "cycle_id": cycle_id, "cycle_as_of": as_of,
                })
                self.assertEqual(first["audit_status"], "FAILED")
                self.assertEqual(first["audit_outcome"], "RECOVERY_QUEUED")
                self.assertEqual(first["audit_error_code"], "CCGP_HTTP_429")
                self.assertEqual(state["stages"]["ccgp"]["status"], "FAILED")
                self.assertEqual(run.call_count, 1)
                send.assert_awaited_once()
                recovery_payload = send.await_args.args[1]
                self.assertEqual(recovery_payload["recovery_mode"], queue.CCGP_LOCAL_RECOVERY_MODE)
                self.assertEqual(send.await_args.kwargs["delay"], 20)
                self.assertEqual(
                    send.await_args.kwargs["idempotency_key"],
                    f"{queue.QUEUE_TOPIC_NAME}:{cycle_id}:ccgp-local-recovery-v1",
                )
                self.assertEqual([call.args[0] for call in sleep.await_args_list], [0.25, 0.75, 2.0])

                recovery = await queue.process_collector_payload(recovery_payload)
                self.assertEqual(recovery["audit_status"], "COMPLETED")
                self.assertEqual(recovery["audit_outcome"], "LOCAL_RECOVERY_ISOLATED")
                self.assertEqual(state["stages"]["ccgp"]["status"], "SKIPPED")
                self.assertEqual(state["stages"]["ccgp"]["attempt_count"], 1)
                self.assertEqual(state["stages"]["ccgp"]["error_message"], expected_error)
                self.assertTrue(all(state["stages"][f"event{i}"]["status"] == "SKIPPED"
                                    for i in range(1, 7)))
                self.assertEqual(stage_queue, ["tjmugh"])
                self.assertEqual(run.call_count, 1)
                self.assertEqual(isolate.call_count, 5)
                run.assert_any_call("ccgp", now=datetime.fromisoformat(as_of))

                while stage_queue:
                    stage = stage_queue.pop(0)
                    result = await queue.process_collector_payload({
                        "schema_version": "0.1", "stage": stage,
                        "cycle_id": cycle_id, "cycle_as_of": as_of,
                    })
                    if stage == "publish":
                        self.assertEqual(result["audit_status"], "COMPLETED")
                        self.assertEqual(state["stages"]["publish"]["status"], "COMPLETED")

                expected = ["ccgp", *queue.STAGE_ORDER[queue.STAGE_ORDER.index("tjmugh"):]]
                self.assertEqual(executed, expected)
                self.assertEqual(executed.count("ccgp"), 1)
                self.assertEqual(
                    ["tjmugh", "tjnothop", "teda", "tjfch", "tjzyefy_intent"],
                    [stage for stage in executed if stage in {
                        "tjmugh", "tjnothop", "teda", "tjfch", "tjzyefy_intent"
                    }],
                )
                self.assertTrue(published["snapshot"]["durable_snapshot_persisted"])
                self.assertTrue(state["stages"]["publish"]["result"]["durable_snapshot_persisted"])
                clear_pending.assert_called_once()
                intraday.assert_awaited_once()
                release.assert_called_once_with(cycle_id)

    async def test_local_recovery_is_rejected_after_business_date_changes(self):
        with collector_modules() as queue, patch.object(
            queue, "_active_cycle_matches", return_value=False
        ), patch.object(queue.runtime, "quarantine_unavailable_source") as isolate, patch.object(
            queue.runtime, "run_stage"
        ) as upstream, patch.object(queue, "_enqueue_stage", new_callable=AsyncMock) as enqueue, patch.object(
            queue, "_release_active_cycle_if_owned"
        ) as release:
            result = await queue.process_collector_payload({
                "schema_version": "0.1", "stage": "ccgp",
                "cycle_id": "prod:2026-11-29",
                "cycle_as_of": "2026-11-29T00:27:29+00:00",
                "recovery_mode": queue.CCGP_LOCAL_RECOVERY_MODE,
                "restriction": "HTTP_429",
            })
            self.assertEqual(result["audit_status"], "FAILED")
            self.assertEqual(result["audit_outcome"], "RECOVERY_SUPERSEDED")
            isolate.assert_not_called()
            upstream.assert_not_called()
            enqueue.assert_not_awaited()
            release.assert_not_called()

    async def test_enqueue_failure_retries_same_recovery_key_without_ccgp_probe(self):
        with collector_modules() as queue:
            as_of = "2026-11-29T00:27:29+00:00"
            state = {"local_date": "2026-11-29", "cycle_as_of": as_of, "stages": {
                "ccgp": {"status": "FAILED", "attempt_count": 1,
                         "error_message": "CCGP_UPSTREAM_ACCESS_RESTRICTED:HTTP_429"}
            }}
            with patch.object(queue, "_active_cycle_matches", return_value=True), patch.object(
                queue, "RuntimeCache", return_value=MagicMock()
            ), patch.object(queue.runtime, "load_status", return_value=state), patch.object(
                queue.runtime, "run_stage"
            ) as upstream, patch.object(
                queue, "send", new_callable=AsyncMock,
                side_effect=[TimeoutError("synthetic timeout"), "accepted-message"],
            ) as send:
                payload = {"schema_version": "0.1", "stage": "ccgp",
                           "cycle_id": "prod:2026-11-29", "cycle_as_of": as_of}
                with self.assertRaises(queue.CollectorLocalRecoveryEnqueueError) as raised:
                    await queue.process_collector_payload(payload)
                self.assertEqual(raised.exception.code, "COLLECTOR_LOCAL_RECOVERY_ENQUEUE_UNCONFIRMED")
                second = await queue.process_collector_payload(payload)
                self.assertEqual(second["audit_outcome"], "RECOVERY_QUEUED")
                upstream.assert_not_called()
                self.assertEqual(send.await_count, 2)
                self.assertEqual(
                    send.await_args_list[0].kwargs["idempotency_key"],
                    send.await_args_list[1].kwargs["idempotency_key"],
                )

    async def test_recovery_enqueue_failure_retries_same_key_without_ccgp_reprobe(self):
        with collector_modules() as queue:
            as_of = "2026-11-29T00:27:29+00:00"
            state = {"local_date": "2026-11-29", "cycle_as_of": as_of, "stages": {
                "ccgp": {"status": "FAILED", "attempt_count": 1,
                         "error_message": "CCGP_UPSTREAM_ACCESS_RESTRICTED:HTTP_429"}
            }}
            with patch.object(queue, "_active_cycle_matches", return_value=True), patch.object(
                queue, "RuntimeCache", return_value=MagicMock()
            ), patch.object(queue.runtime, "load_status", return_value=state), patch.object(
                queue.runtime, "run_stage"
            ) as upstream, patch.object(
                queue, "send", new_callable=AsyncMock,
                side_effect=[TimeoutError("synthetic timeout"), "accepted-message"],
            ) as send:
                payload = {"schema_version": "0.1", "stage": "ccgp",
                           "cycle_id": "prod:2026-11-29", "cycle_as_of": as_of}
                with self.assertRaises(queue.CollectorLocalRecoveryEnqueueError) as raised:
                    await queue.process_collector_payload(payload)
                self.assertEqual(
                    raised.exception.code, "COLLECTOR_LOCAL_RECOVERY_ENQUEUE_UNCONFIRMED"
                )
                second = await queue.process_collector_payload(payload)
                self.assertEqual(second["audit_outcome"], "RECOVERY_QUEUED")
                upstream.assert_not_called()
                self.assertEqual(send.await_count, 2)
                self.assertEqual(
                    send.await_args_list[0].kwargs["idempotency_key"],
                    send.await_args_list[1].kwargs["idempotency_key"],
                )

    async def test_recovery_send_timeout_then_duplicate_key_is_accepted_without_ccgp_reprobe(self):
        with collector_modules() as queue:
            as_of = "2026-11-29T00:27:29+00:00"
            error = "CCGP_UPSTREAM_ACCESS_RESTRICTED:HTTP_429"
            state = {"local_date": "2026-11-29", "cycle_as_of": as_of, "stages": {}}

            def run_once(stage, *, now=None):
                self.assertEqual(stage, "ccgp")
                state["stages"]["ccgp"] = {
                    "status": "FAILED", "attempt_count": 1, "error_message": error,
                }
                return 503, {"error": error, "attempt_count": 1}

            with patch.object(queue, "_active_cycle_matches", return_value=True), patch.object(
                queue, "RuntimeCache", return_value=MagicMock()
            ), patch.object(queue.runtime, "load_status", side_effect=lambda _cache: deepcopy(state)), patch.object(
                queue.runtime, "run_stage", side_effect=run_once
            ) as upstream, patch.object(
                queue.runtime, "quarantine_unavailable_source", return_value=False
            ), patch.object(queue.asyncio, "sleep", new_callable=AsyncMock), patch.object(
                queue, "send", new_callable=AsyncMock,
                side_effect=[
                    ConnectionError("response timed out after server accepted the message"),
                    queue.DuplicateIdempotencyKeyError("duplicate idempotency key"),
                ],
            ) as send:
                original = {
                    "schema_version": "0.1", "stage": "ccgp",
                    "cycle_id": "prod:2026-11-29", "cycle_as_of": as_of,
                }
                with self.assertRaises(queue.CollectorLocalRecoveryEnqueueError):
                    await queue.process_collector_payload(original)
                second = await queue.process_collector_payload(original)
                self.assertEqual(second["audit_status"], "FAILED")
                self.assertEqual(second["audit_outcome"], "RECOVERY_QUEUED")
                self.assertEqual(second["audit_error_code"], "CCGP_HTTP_429")
                upstream.assert_called_once()
                self.assertEqual(send.await_count, 2)
                first, retry = send.await_args_list
                self.assertEqual(first.args[0], retry.args[0])
                self.assertEqual(first.args[1], retry.args[1])
                self.assertEqual(first.kwargs["idempotency_key"], retry.kwargs["idempotency_key"])
                self.assertEqual(
                    retry.kwargs["idempotency_key"],
                    "medicalchannelai-refresh-v2:prod:2026-11-29:ccgp-local-recovery-v1",
                )

    async def test_hospital_handoff_timeout_then_duplicate_key_is_accepted(self):
        with collector_modules() as queue:
            as_of = "2026-11-29T00:27:29+00:00"
            state = {"local_date": "2026-11-29", "cycle_as_of": as_of, "stages": {
                "ccgp": {
                    "status": "SKIPPED", "attempt_count": 1,
                    "error_message": "CCGP_UPSTREAM_ACCESS_RESTRICTED:HTTP_429",
                    "result": {"source_status": "UNAVAILABLE"},
                },
                **{f"event{i}": {"status": "SKIPPED"} for i in range(1, 7)},
            }}
            payload = {
                "schema_version": "0.1", "stage": "ccgp",
                "cycle_id": "prod:2026-11-29", "cycle_as_of": as_of,
                "recovery_mode": queue.CCGP_LOCAL_RECOVERY_MODE,
                "restriction": "HTTP_429",
            }
            with patch.object(queue, "_active_cycle_matches", return_value=True), patch.object(
                queue, "RuntimeCache", return_value=MagicMock()
            ), patch.object(queue.runtime, "load_status", return_value=state), patch.object(
                queue.runtime, "run_stage"
            ) as upstream, patch.object(
                queue, "send", new_callable=AsyncMock,
                side_effect=[
                    ConnectionError("hospital handoff response timed out after acceptance"),
                    queue.DuplicateIdempotencyKeyError("duplicate idempotency key"),
                ],
            ) as send:
                with self.assertRaises(ConnectionError):
                    await queue.process_collector_payload(payload)
                result = await queue.process_collector_payload(payload)
                self.assertEqual(result["audit_status"], "COMPLETED")
                self.assertEqual(result["audit_outcome"], "LOCAL_RECOVERY_ISOLATED")
                upstream.assert_not_called()
                self.assertEqual(send.await_count, 2)
                first, retry = send.await_args_list
                self.assertEqual(first.args[1], retry.args[1])
                self.assertEqual(first.kwargs["idempotency_key"], retry.kwargs["idempotency_key"])
                self.assertEqual(
                    retry.kwargs["idempotency_key"],
                    "medicalchannelai-refresh-v2:prod:2026-11-29:tjmugh",
                )

    def test_preview_cannot_use_production_snapshot_publisher(self):
        with collector_modules() as queue, patch.dict("os.environ", {"VERCEL_ENV": "preview"}), patch.object(
            queue.runtime, "urlopen"
        ) as open_url:
            with self.assertRaisesRegex(queue.runtime.CollectorStageBlocked,
                                        "DURABLE_PRODUCTION_PUBLISH_DISABLED_OUTSIDE_PRODUCTION"):
                queue.runtime._persist_verified_snapshot_durably({})
            open_url.assert_not_called()
