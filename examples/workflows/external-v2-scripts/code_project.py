import json

def main(http_body: str, http_status: int,
         start_project_id: str, start_project_name: str = "") -> dict:
    wanted = (start_project_id or "").strip()
    if not wanted:
        raise ValueError(
            "project_id is required; refusing to auto-select a project for a write")
    if int(http_status or 0) != 200:
        raise ValueError(
            f"project verification failed: projects HTTP {http_status}; refusing to write")
    try:
        data = json.loads(http_body) if http_body else {}
    except Exception:
        raise ValueError(
            "project verification failed: projects response is not JSON; refusing to write")
    projects = data.get("projects", []) if isinstance(data, dict) else []
    if not isinstance(projects, list):
        raise ValueError(
            "project verification failed: projects response has no project list; refusing to write")
    for p in projects:
        if isinstance(p, dict) and str(p.get("projectId", "")) == wanted:
            return {"project_id": wanted,
                    "project_name": str(p.get("name") or start_project_name or ""),
                    "warning": ""}
    raise ValueError(
        f"project {wanted!r} not found in the project directory; refusing to write")
