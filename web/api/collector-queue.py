from __future__ import annotations

import asyncio
from http.server import BaseHTTPRequestHandler
from datetime import datetime
from zoneinfo import ZoneInfo

from collector_audit import emit_collector_audit

from vercel.queue import Message, Topic, accept_and_handle, subscribe

from collector_queue import (
    process_collector_payload, STAGE_ORDER,
    CCGP_LOCAL_RECOVERY_MODE, CCGP_LOCAL_RECOVERY_AUDIT_STAGE,
)

QUEUE_TOPIC = Topic[dict[str, object]]("medicalchannelai-refresh-v2")
CONSUMER_GROUP = "api/collector-queue.py"


def _deep_delivery(payload: object) -> tuple[str, str, str, str] | None:
    if not isinstance(payload, dict) or payload.get("schema_version") != "0.1":
        return None
    if payload.get("mode"):
        return None  # incremental tick/source jobs keep their existing policy
    stage = str(payload.get("stage") or "")
    cycle_id = str(payload.get("cycle_id") or "")
    cycle_as_of = str(payload.get("cycle_as_of") or "")
    if stage not in STAGE_ORDER or not cycle_id.startswith("prod:"):
        return None
    try:
        instant = datetime.fromisoformat(cycle_as_of.replace("Z", "+00:00"))
        if instant.tzinfo is None:
            return None
        business_date = instant.astimezone(ZoneInfo("Asia/Shanghai")).date().isoformat()
    except ValueError:
        return None
    if payload.get("recovery_mode") == CCGP_LOCAL_RECOVERY_MODE:
        if stage != "ccgp" or cycle_id != f"prod:{business_date}":
            return None
        stage = CCGP_LOCAL_RECOVERY_AUDIT_STAGE
    return cycle_id, cycle_as_of, stage, business_date


def _safe_worker_error_code(error: Exception) -> str:
    value = str(getattr(error, "code", "") or "QUEUE_WORKER_ERROR").upper()
    if value and len(value) <= 64 and all(char.isalnum() or char == "_" for char in value):
        return value
    return "QUEUE_WORKER_ERROR"


def _finalize_audit(
    *, cycle_id: str, cycle_as_of: str, stage: str,
    result: object,
) -> None:
    if isinstance(result, dict):
        status = str(result.get("audit_status") or "COMPLETED")
        outcome = str(result.get("audit_outcome") or "DELIVERY_COMPLETED")
        error_code = result.get("audit_error_code")
        attempts = result.get("audit_attempt_count")
        count = result.get("audit_new_verified_record_count")
    else:
        status = "COMPLETED"
        outcome = "DELIVERY_IGNORED"
        error_code = None
        attempts = None
        count = None
    if status not in {"COMPLETED", "FAILED"}:
        status = "FAILED"
        outcome = "AUDIT_RESULT_INVALID"
        error_code = "QUEUE_AUDIT_RESULT_INVALID"
    if not emit_collector_audit(
        cycle_id=cycle_id, cycle_as_of=cycle_as_of, stage=stage,
        status=status, outcome=outcome,
        error_code=error_code if isinstance(error_code, str) else None,
        attempt_count=attempts if type(attempts) is int else None,
        new_verified_record_count=count if type(count) is int else None,
    ):
        print(f"COLLECTOR_AUDIT_FINALIZE_UNCONFIRMED:{stage}", flush=True)


@subscribe(
    topic=QUEUE_TOPIC,
    consumer_group=CONSUMER_GROUP,
    retry_after=150,
    max_concurrency=1,
    max_attempts=3,
)
async def collector_worker(message: Message[dict[str, object]]) -> None:
    payload = message.payload
    if not isinstance(payload, dict):
        return
    audit = _deep_delivery(payload)
    if audit:
        cycle_id, cycle_as_of, stage, _business_date = audit
        emit_collector_audit(
            cycle_id=cycle_id, cycle_as_of=cycle_as_of, stage=stage,
            status="RUNNING", outcome="QUEUE_DELIVERED",
        )
    try:
        outcome = await process_collector_payload(payload)
    except asyncio.CancelledError:
        if audit:
            emit_collector_audit(
                cycle_id=cycle_id, cycle_as_of=cycle_as_of, stage=stage,
                status="FAILED", outcome="WORKER_CANCELLED",
                error_code="QUEUE_WORKER_CANCELLED",
            )
        raise
    except Exception as exc:
        if audit:
            emit_collector_audit(
                cycle_id=cycle_id, cycle_as_of=cycle_as_of, stage=stage,
                status="FAILED", outcome="WORKER_EXCEPTION",
                error_code=_safe_worker_error_code(exc),
            )
        raise
    if audit:
        _finalize_audit(
            cycle_id=cycle_id, cycle_as_of=cycle_as_of, stage=stage,
            result=outcome,
        )


class handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        raw_length = str(self.headers.get("content-length") or "0").strip()
        try:
            content_length = max(0, int(raw_length))
        except ValueError:
            content_length = 0
        body = self.rfile.read(content_length) if content_length else b""
        headers = {str(key): str(value) for key, value in self.headers.items()}

        try:
            asyncio.run(accept_and_handle(body, headers, lease_duration=300))
        except Exception:
            self.send_response(500)
            self.end_headers()
            return

        self.send_response(204)
        self.send_header("Cache-Control", "no-store, max-age=0")
        self.end_headers()

    def do_GET(self) -> None:
        self.send_response(405)
        self.send_header("Allow", "POST")
        self.end_headers()
