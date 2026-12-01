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
    fake_queue.Message = _Generic
    fake_queue.Topic = _Topic
    fake_queue.accept_and_handle = AsyncMock()
    fake_queue.send = AsyncMock()
    fake_queue.subscribe = lambda **kwargs: (lambda function: function)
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
        yield module


class VercelQueueAuditFinalizationTests(unittest.IsolatedAsyncioTestCase):
    def _payload(self):
        return {
            "schema_version": "0.1",
            "stage": "teda",
            "cycle_id": "prod:2026-12-01",
            "cycle_as_of": "2026-12-01T00:27:29+00:00",
        }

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
