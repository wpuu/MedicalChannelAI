from __future__ import annotations

import asyncio
import importlib.util
import sys
import unittest
from contextlib import contextmanager
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

WEB_ROOT = Path(__file__).resolve().parents[2]


class _Generic:
    @classmethod
    def __class_getitem__(cls, item):
        return cls


class _Topic(_Generic):
    def __init__(self, name: str):
        self.name = name


@contextmanager
def worker_module():
    fake_vercel = ModuleType("vercel")
    fake_functions = ModuleType("vercel.functions")
    fake_functions.RuntimeCache = MagicMock()
    fake_queue = ModuleType("vercel.queue")
    class DuplicateIdempotencyKeyError(Exception):
        pass
    fake_queue.DuplicateIdempotencyKeyError = DuplicateIdempotencyKeyError
    fake_queue.Message = _Generic
    fake_queue.Topic = _Topic
    registered = []
    def subscribe(**kwargs):
        def register(function):
            registered.append((function, kwargs))
            return function
        return register
    async def deliver(message):
        if len(registered) != 1:
            raise RuntimeError("QUEUE_CONSUMER_REGISTRATION_INVALID")
        function, _ = registered[0]
        await function(message)
    fake_queue.accept_and_handle = AsyncMock(side_effect=deliver)
    fake_queue.send = AsyncMock()
    fake_queue.subscribe = subscribe
    with patch.dict(sys.modules, {
        "vercel": fake_vercel,
        "vercel.functions": fake_functions,
        "vercel.queue": fake_queue,
    }), patch.object(sys, "path", [str(WEB_ROOT), *sys.path]):
        spec = importlib.util.spec_from_file_location(
            "collector_queue_audit_worker_test",
            WEB_ROOT / "api" / "collector-queue.py",
        )
        module = importlib.util.module_from_spec(spec)
        assert spec and spec.loader
        spec.loader.exec_module(module)
        module.test_registered_consumers = registered
        yield module


class VercelQueueAuditFinalizationTests(unittest.IsolatedAsyncioTestCase):
    def _payload(self):
        return {
            "schema_version": "0.1",
            "stage": "teda",
            "cycle_id": "prod:2026-12-01",
            "cycle_as_of": "2026-12-01T00:27:29+00:00",
        }

    async def test_registered_consumer_dispatches_actual_payload_and_finalizes(self):
        with worker_module() as worker:
            self.assertEqual(len(worker.test_registered_consumers), 1)
            function, options = worker.test_registered_consumers[0]
            self.assertIs(function, worker.collector_worker)
            self.assertTrue(asyncio.iscoroutinefunction(function))
            self.assertEqual(options["consumer_group"], "api/collector-queue.py")
            process = AsyncMock(return_value={
                "audit_status": "COMPLETED",
                "audit_outcome": "SKIPPED",
                "audit_error_code": "SOURCE_UNAVAILABLE",
            })
            payload = self._payload()
            with patch.object(worker, "process_collector_payload", process), \
                 patch.object(worker, "emit_collector_audit", return_value=True) as emit:
                await worker.accept_and_handle(SimpleNamespace(payload=payload))
            process.assert_awaited_once_with(payload)
            self.assertEqual(emit.call_count, 2)
            self.assertEqual(emit.call_args.kwargs["outcome"], "SKIPPED")

    async def test_local_recovery_delivery_has_independent_audit_key(self):
        with worker_module() as worker:
            payload = {**self._payload(), "stage": "ccgp",
                       "recovery_mode": worker.CCGP_LOCAL_RECOVERY_MODE,
                       "restriction": "HTTP_429"}
            process = AsyncMock(return_value={
                "audit_status": "COMPLETED",
                "audit_outcome": "LOCAL_RECOVERY_ISOLATED",
                "audit_error_code": "SOURCE_UNAVAILABLE",
            })
            with patch.object(worker, "process_collector_payload", process), \
                 patch.object(worker, "emit_collector_audit", return_value=True) as emit:
                await worker.accept_and_handle(SimpleNamespace(payload=payload))
            self.assertEqual([call.kwargs["stage"] for call in emit.call_args_list],
                             ["ccgp_recovery", "ccgp_recovery"])
            self.assertEqual(emit.call_args.kwargs["outcome"], "LOCAL_RECOVERY_ISOLATED")
            process.assert_awaited_once_with(payload)

    async def test_final_state_uses_process_result_not_immediate_cache_readback(self):
        with worker_module() as worker:
            process = AsyncMock(return_value={
                "audit_status": "COMPLETED",
                "audit_outcome": "SKIPPED",
                "audit_error_code": "SOURCE_UNAVAILABLE",
                "audit_attempt_count": 1,
                "audit_new_verified_record_count": 0,
            })
            with patch.object(worker, "process_collector_payload", process), \
                 patch.object(worker, "emit_collector_audit", side_effect=[True, True]) as emit:
                await worker.collector_worker(SimpleNamespace(payload=self._payload()))
            self.assertEqual(emit.call_count, 2)
            final = emit.call_args_list[1].kwargs
            self.assertEqual(final["status"], "COMPLETED")
            self.assertEqual(final["outcome"], "SKIPPED")
            self.assertEqual(final["error_code"], "SOURCE_UNAVAILABLE")
            self.assertEqual(final["attempt_count"], 1)
            self.assertEqual(final["new_verified_record_count"], 0)
            process.assert_awaited_once()

    async def test_worker_exception_finalizes_failed_then_preserves_queue_retry(self):
        with worker_module() as worker:
            process = AsyncMock(side_effect=RuntimeError("sensitive text must not be logged"))
            with patch.object(worker, "process_collector_payload", process), \
                 patch.object(worker, "emit_collector_audit", side_effect=[True, True]) as emit:
                with self.assertRaisesRegex(RuntimeError, "sensitive text"):
                    await worker.collector_worker(SimpleNamespace(payload=self._payload()))
            self.assertEqual(emit.call_count, 2)
            final = emit.call_args_list[1].kwargs
            self.assertEqual(final["status"], "FAILED")
            self.assertEqual(final["outcome"], "WORKER_EXCEPTION")
            self.assertEqual(final["error_code"], "QUEUE_WORKER_ERROR")

    async def test_worker_cancellation_finalizes_failed_then_propagates(self):
        with worker_module() as worker:
            process = AsyncMock(side_effect=asyncio.CancelledError())
            with patch.object(worker, "process_collector_payload", process), \
                 patch.object(worker, "emit_collector_audit", side_effect=[True, True]) as emit:
                with self.assertRaises(asyncio.CancelledError):
                    await worker.collector_worker(SimpleNamespace(payload=self._payload()))
            self.assertEqual(emit.call_count, 2)
            final = emit.call_args_list[1].kwargs
            self.assertEqual(final["status"], "FAILED")
            self.assertEqual(final["outcome"], "WORKER_CANCELLED")
            self.assertEqual(final["error_code"], "QUEUE_WORKER_CANCELLED")


if __name__ == "__main__":
    unittest.main()
