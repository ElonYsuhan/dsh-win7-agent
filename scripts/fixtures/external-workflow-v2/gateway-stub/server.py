#!/usr/bin/env python3
"""Deterministic loopback-only HTTP stub for SageAgent workflow integration tests.

This stub has no HESYN client, no Gateway imports, no persistence, and no outbound
network access. It is intentionally a protocol fixture, not a production server.
"""
from __future__ import annotations

import argparse
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

LOCK = threading.RLock()
MODES: dict[str, str] = {}
REQUESTS: list[dict] = []
STATE: dict = {"counter": 0, "builds": {}, "runs": {}, "idempotency": {}, "frozen": {}}
PROJECTS = [{"id": "test-project-record", "projectId": "test-project-001",
             "name": "隔离测试工程", "updatedAt": "2026-01-01T00:00:00Z"}]


def reset() -> None:
    with LOCK:
        REQUESTS.clear()
        MODES.clear()
        STATE.clear()
        STATE.update({"counter": 0, "builds": {}, "runs": {}, "idempotency": {}, "frozen": {}})


class Handler(BaseHTTPRequestHandler):
    server_version = "SageAgentWorkflowStub/1.0"

    def log_message(self, fmt, *args):
        # Keep request details available only via the local test-control endpoint.
        return

    def _json(self, status: int, body: object):
        raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        try:
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _read(self) -> dict:
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length > 2_000_000:
            raise ValueError("request body exceeds 2MB test limit")
        raw = self.rfile.read(length) if length else b"{}"
        value = json.loads(raw.decode("utf-8"))
        if not isinstance(value, dict):
            raise ValueError("request body must be a JSON object")
        return value

    def _record(self, body: dict | None = None):
        with LOCK:
            entry = {"method": self.command, "path": urlparse(self.path).path,
                     "body": body or {}, "idempotencyKey": self.headers.get("Idempotency-Key"),
                     "at": time.time()}
            REQUESTS.append(entry)
            return len(REQUESTS)

    def _mode(self, case_id: str) -> str:
        with LOCK:
            return MODES.get(case_id, "success")

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/health":
            return self._json(200, {"ok": True, "service": self.server_version,
                                    "upstreamConnected": False})
        if path == "/api/v1/projects":
            self._record()
            return self._json(200, {"projects": PROJECTS})
        if path == "/_test/cases":
            return self._json(200, {"cases": ["happy-path", "invalid-input", "confirmation-required",
                "business-failure", "partial-success", "running", "malformed-json", "server-error",
                "slow-response", "connection-drop", "uncertain-write", "revision-conflict",
                "duplicate-request"]})
        if path == "/_test/requests":
            with LOCK:
                return self._json(200, {"requests": list(REQUESTS)})
        if path == "/_test/state":
            with LOCK:
                return self._json(200, {"state": dict(STATE), "modes": dict(MODES)})
        if path.startswith("/api/v1/modules/builds/"):
            build_id = path.rsplit("/", 1)[-1]
            self._record()
            with LOCK:
                result = STATE["builds"].get(build_id)
            return self._json(200, result) if result else self._json(404, {"code": "NOT_FOUND"})
        if path.startswith("/api/v1/runs/"):
            run_id = path.rsplit("/", 1)[-1]
            self._record()
            if run_id == "probe-error-success":
                return self._json(503, {"status": "succeeded"})
            if run_id == "probe-large-pending":
                with LOCK:
                    STATE["counter"] += 1
                    count = STATE["counter"]
                return self._json(200, {"status": "running" if count < 4 else "succeeded",
                                        "detail": "x" * 100000 if count < 4 else "done"})
            with LOCK:
                result = STATE["runs"].get(run_id)
                if result and int(result.get("pollsRemaining", 0)) > 0:
                    result["pollsRemaining"] -= 1
                elif result:
                    result["status"] = result.get("finalStatus", "succeeded")
                    result["verification"] = {"status": "passed", "checks": [], "failed": []}
            return self._json(200, result) if result else self._json(404, {"code": "NOT_FOUND"})
        return self._json(404, {"code": "NOT_FOUND", "path": path})

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            body = self._read()
        except Exception as exc:
            return self._json(400, {"code": "INVALID_JSON", "message": str(exc)})
        if path == "/_test/reset":
            reset()
            return self._json(200, {"ok": True})
        if path == "/_test/mode":
            case_id, mode = str(body.get("caseId", "")), str(body.get("mode", ""))
            allowed = {"success", "invalid-input", "confirmation-required", "business-failure", "business-failure-200",
                "partial-success", "running", "malformed-json", "server-error", "slow-response",
                "connection-drop", "uncertain-write", "revision-conflict", "duplicate-request"}
            if not case_id or mode not in allowed:
                return self._json(422, {"code": "INVALID_MODE", "allowed": sorted(allowed)})
            with LOCK:
                MODES[case_id] = mode
            return self._json(200, {"ok": True, "caseId": case_id, "mode": mode})
        index = self._record(body)
        case_id = str(body.get("testCaseId", "happy-path"))
        mode = self._mode(case_id)
        if mode == "slow-response":
            time.sleep(3)
        if mode == "connection-drop":
            self.close_connection = True
            return
        if mode == "malformed-json":
            raw = b'{"broken":'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            try:
                self.wfile.write(raw)
            except (BrokenPipeError, ConnectionResetError):
                pass
            return
        if mode == "server-error":
            return self._json(503, {"code": "STUB_UNAVAILABLE", "message": "deterministic stub failure"})
        if mode == "invalid-input":
            return self._json(422, {"code": "INPUT_INCOMPLETE", "message": "required input missing",
                                    "issues": [{"path": "input", "message": "missing"}]})
        if mode == "revision-conflict":
            return self._json(409, {"code": "REVISION_CONFLICT", "message": "simulated conflict"})
        if path == "/api/v1/scenarios/freeze":
            if mode == "business-failure":
                return self._json(422, {"code": "INPUT_CONFLICT", "message": "simulated plan conflict"})
            result = {"scenarioId": "scenario_test_001", "scenarioHash": "sha256:test-plan-hash",
                "sourceTextHash": "sha256:test-source-hash", "sourceHashBasis": "original_text",
                "scenarioVersion": "2.0", "plan": body.get("plan", {})}
            with LOCK:
                STATE["frozen"][result["scenarioId"]] = {**result, "projectId": body.get("plan", {}).get("project", {}).get("projectId", "test-project-001")}
            return self._json(200, result)
        if path == "/api/v1/scenarios/compile":
            if mode == "confirmation-required":
                return self._json(409, {"code": "CONFIRMATION_REQUIRED", "message": "hash confirmation required"})
            frozen = STATE["frozen"].get(body.get("scenarioId"))
            if not frozen or body.get("confirmedScenarioHash") != frozen["scenarioHash"] or body.get("confirmedSourceTextHash") != frozen["sourceTextHash"]:
                return self._json(409, {"code": "CONFIRMATION_REQUIRED", "message": "frozen confirmation mismatch"})
            if body.get("projectId") != frozen["projectId"]:
                return self._json(409, {"code": "PROJECT_ID_CONFLICT", "message": "frozen project mismatch"})
            result = {"status": "compiled", "compileId": "compile_test_001",
                "scenarioId": body.get("scenarioId", "scenario_test_001"),
                "scenarioHash": "sha256:test-plan-hash", "planHash": "sha256:test-plan-hash",
                "specId": "spec_test_001", "specHash": "sha256:test-spec-hash",
                "projectId": body.get("projectId", "test-project-001"),
                "operations": {}, "checks": [], "warnings": [], "errors": []}
            return self._json(200, result)
        if path == "/api/v1/modules/build":
            if mode == "business-failure-200":
                return self._json(200, {"status": "failed", "code": "BUSINESS_REJECTED",
                                        "verification": {"status": "failed"}})
            idempotency_key = self.headers.get("Idempotency-Key") or str(body.get("runKey", ""))
            if mode == "duplicate-request" and idempotency_key:
                with LOCK:
                    prior = STATE["idempotency"].get(idempotency_key)
                    if prior:
                        return self._json(200, prior)
            build_id = "build_test_%06d" % index
            if mode == "uncertain-write":
                # Simulates a side effect that may have happened; caller must reconcile.
                with LOCK:
                    STATE["builds"][build_id] = {"buildId": build_id, "status": "uncertain",
                        "projectId": body.get("projectId", "test-project-001"),
                        "verification": {"status": "unknown", "checks": [], "failed": []}}
                return self._json(502, {"code": "UNCERTAIN_WRITE", "buildId": build_id,
                                        "message": "reconcile before retry"})
            if mode == "running":
                run_id = "run_test_%06d" % index
                result = {"runId": run_id, "buildId": build_id, "status": "running", "projectId": body.get("projectId", "test-project-001")}
                with LOCK:
                    STATE["runs"][run_id] = {**result, "pollsRemaining": 2, "finalStatus": "succeeded"}
                return self._json(202, result)
            verification_status = "failed" if mode in ("partial-success",) else "passed"
            status = "partial" if mode == "partial-success" else "succeeded"
            result = {"buildId": build_id, "status": status,
                "specId": body.get("specId", "spec_test_001"),
                "projectId": body.get("projectId", "test-project-001"),
                "verification": {"status": verification_status,
                    "checks": [{"id": "stub:check", "passed": verification_status == "passed",
                                "expected": "passed", "actual": verification_status}],
                    "failed": [] if verification_status == "passed" else [{"id": "stub:check", "passed": False}]},
                "summary": "stub " + status}
            with LOCK:
                STATE["builds"][build_id] = result
                if idempotency_key:
                    STATE["idempotency"][idempotency_key] = result
            return self._json(200, result)
        return self._json(404, {"code": "NOT_FOUND", "path": path})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18761)
    args = parser.parse_args()
    if args.host not in ("127.0.0.1", "localhost"):
        raise SystemExit("Refusing non-loopback bind: this is an unauthenticated test stub")
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"SageAgent Gateway Stub listening at http://{args.host}:{server.server_port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
