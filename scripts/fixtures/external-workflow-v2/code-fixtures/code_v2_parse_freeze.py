import json

def main(body: str, status_code: int) -> dict:
    try:
        data = json.loads(body) if body else {}
    except Exception:
        data = {}
    scenario_id = str(data.get("scenarioId") or "")
    scenario_hash = str(data.get("scenarioHash") or "")
    plan = data.get("plan") or {}
    issues = data.get("issues") or []
    error_message = str(data.get("message") or data.get("hint") or "")
    if not scenario_id and not error_message:
        error_message = f"scenario freeze failed: HTTP {status_code}"
    status = "awaiting_confirmation" if scenario_id else "failed"
    error_code = "" if scenario_id else str(data.get("code") or "INPUT_INCOMPLETE")
    message = (
        "请核对提取清单；确认后将 scenario_id 和 confirmed_scenario_hash 重跑"
        if scenario_id else error_message
    )
    return {
        "status": status,
        "error_code": error_code,
        "message": message,
        "scenario_id": scenario_id,
        "scenario_hash": scenario_hash,
        "source_text_hash": str(data.get("sourceTextHash") or ""),
        "source_hash_basis": str(data.get("sourceHashBasis") or ""),
        "scenario_version": str(data.get("scenarioVersion") or ""),
        "plan_json": json.dumps(plan, ensure_ascii=False),
        "issues_json": json.dumps(issues, ensure_ascii=False),
        "error_message": error_message,
    }
