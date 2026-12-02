import json

def main(scenario_id: str, project_id: str, confirmed_hash: str,
         confirmed_source_hash: str, run_key: str) -> dict:
    body = {
        "scenarioId": scenario_id,
        "projectId": project_id,
        "confirmedScenarioHash": confirmed_hash,
        "confirmedSourceTextHash": confirmed_source_hash,
        "runKey": run_key,
    }
    return {"body_json": json.dumps(body, ensure_ascii=False)}
