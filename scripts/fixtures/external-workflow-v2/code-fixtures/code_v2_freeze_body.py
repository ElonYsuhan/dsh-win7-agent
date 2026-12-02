import json

def main(plan_json: str, source_text: str, run_key: str) -> dict:
    plan = json.loads(plan_json)
    body = {"freezeKey": run_key, "plan": plan,
            "sourceText": source_text, "includePlan": True}
    return {"body_json": json.dumps(body, ensure_ascii=False)}
