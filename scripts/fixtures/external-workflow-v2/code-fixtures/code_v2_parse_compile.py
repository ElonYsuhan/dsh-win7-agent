import json

def main(body: str, status_code: int) -> dict:
    try:
        data = json.loads(body) if body else {}
    except Exception:
        data = {}
    status = str(data.get("status") or "")
    errors = data.get("errors") or []
    if not isinstance(errors, list):
        errors = [errors]
    error_message = str(data.get("message") or data.get("hint") or "")
    if not error_message and errors:
        first = errors[0]
        if isinstance(first, dict):
            error_message = str(first.get("message") or "")
    if not status and not error_message:
        error_message = f"scenario compile failed: HTTP {status_code}"
    if not status:
        status = "blocked"
    error_code = str(
        data.get("code")
        or ("" if status == "compiled" else "ACTION_COMPILE_FAILED")
    )
    return {
        "status": status,
        "error_code": error_code,
        "compile_id": str(data.get("compileId") or ""),
        "spec_id": str(data.get("specId") or ""),
        "spec_hash": str(data.get("specHash") or ""),
        "plan_hash": str(data.get("planHash") or ""),
        "scenario_id": str(data.get("scenarioId") or ""),
        "source_text_hash": str(data.get("sourceTextHash") or ""),
        "source_hash_basis": str(data.get("sourceHashBasis") or ""),
        "scenario_version": str(data.get("scenarioVersion") or ""),
        "errors_json": json.dumps(errors, ensure_ascii=False),
        "operations_json": json.dumps(data.get("operations") or {}, ensure_ascii=False),
        "checks_json": json.dumps(data.get("checks") or [], ensure_ascii=False),
        "warnings_json": json.dumps(data.get("warnings") or [], ensure_ascii=False),
        "error_message": error_message,
    }
