def main(response):
    body = response.get("body") or {}
    error = response.get("error") or {}
    status = body.get("status", "")
    if error.get("uncertain") or body.get("code") == "UNCERTAIN_WRITE":
        status = "uncertain"
    elif error:
        status = "failed"
    elif status == "succeeded" and body.get("verification", {}).get("status") != "passed":
        status = "failed"
    elif status not in ("succeeded", "partial", "running", "pending", "queued"):
        status = "failed"
    return {"status": status, "run_id": body.get("runId", ""),
            "result": body, "error": error}
