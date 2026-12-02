import json

def main(spec_id: str, project_id: str, run_key: str) -> dict:
    body = {"specId": spec_id, "projectId": project_id,
            "runKey": run_key, "compact": True}
    return {"body_json": json.dumps(body, ensure_ascii=False)}
