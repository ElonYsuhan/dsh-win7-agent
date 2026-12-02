#!/usr/bin/env python3
"""Edge-case assertions for Code fixtures beyond golden samples."""
import ast, json, re, pathlib, sys

out = pathlib.Path(__file__).resolve().parent / "code-fixtures"
errors = []
passed = 0

def load(fixture_id):
    src = (out / (fixture_id + ".py")).read_text(encoding="utf-8")
    ns = {"json": json, "re": re, "ast": ast}
    exec(compile(src, fixture_id + ".py", "exec"), ns)
    return ns["main"]

def ok(label):
    global passed; passed += 1; print("PASS", label)

def fail(label):
    errors.append(label); print("FAIL", label)

# --- code_clean ---
clean = load("code_clean")

r = clean(llm_output='```json\n{"a":1}\n```')
assert json.loads(r["spec_json"]) == {"a": 1}; ok("clean: markdown fences")

r = clean(llm_output='<think>\nsome reasoning\n</think>\n{"b":2}')
assert json.loads(r["spec_json"]) == {"b": 2}; ok("clean: think tags")

r = clean(llm_output='{"c":3}\n<think>\nunfinished thought')
assert json.loads(r["spec_json"]) == {"c": 3}; ok("clean: unclosed think")

r = clean(llm_output='Here is the result:\n{"d":4}\nDone.')
assert json.loads(r["spec_json"]) == {"d": 4}; ok("clean: surrounding prose")

r = clean(llm_output="{'e': 5}")
assert json.loads(r["spec_json"]) == {"e": 5}; ok("clean: ast.literal_eval")

try:
    clean(llm_output="not json at all")
    fail("clean: invalid should raise")
except ValueError:
    ok("clean: invalid JSON raises")

try:
    clean(llm_output="")
    fail("clean: empty should raise")
except ValueError:
    ok("clean: empty raises")

# --- code_project ---
proj = load("code_project")

try:
    proj(http_body='{"projects":[]}', http_status=200, start_project_id="", start_project_name="")
    fail("project: empty id should raise")
except ValueError:
    ok("project: empty id raises")

try:
    proj(http_body='{"projects":[]}', http_status=500, start_project_id="p-1", start_project_name="")
    fail("project: 500 should raise")
except ValueError:
    ok("project: HTTP 500 raises")

try:
    proj(http_body='{"projects":[{"projectId":"p-1"}]}', http_status=200, start_project_id="p-999", start_project_name="")
    fail("project: unknown id should raise")
except ValueError:
    ok("project: unknown id raises")

try:
    proj(http_body="not json", http_status=200, start_project_id="p-1", start_project_name="")
    fail("project: malformed should raise")
except ValueError:
    ok("project: malformed JSON raises")

# --- code_v2_parse_freeze ---
pf = load("code_v2_parse_freeze")

r = pf(body="", status_code=502)
assert r["status"] == "failed"; assert r["error_code"] == "INPUT_INCOMPLETE"
ok("parse_freeze: empty body + 502")

r = pf(body='{"code":"INPUT_INCOMPLETE","message":"missing plan"}', status_code=422)
assert r["status"] == "failed"; assert r["error_code"] == "INPUT_INCOMPLETE"
ok("parse_freeze: error body")

# --- code_v2_parse_compile ---
pc = load("code_v2_parse_compile")

r = pc(body="", status_code=500)
assert r["status"] == "blocked"; assert r["error_code"] == "ACTION_COMPILE_FAILED"
ok("parse_compile: empty body + 500")

r = pc(body='{"status":"blocked","errors":[{"message":"missing actor"}]}', status_code=200)
assert r["status"] == "blocked"; assert "missing actor" in r["error_message"]
ok("parse_compile: errors list")

# --- code_assemble: modify mode acceptance defaults ---
asm = load("code_assemble")
spec_in = json.dumps({"project": {"name": "t"}, "entities": [{"key": "e1", "role": "r", "lon": 120, "lat": 30}], "camera": {"lon": 120, "lat": 30}})
r = asm(spec_json=spec_in, project_id="p-1")
spec_out = json.loads(r["spec_json"])
assert spec_out["mode"] == "modify"
assert spec_out["acceptance"]["allowExtraEntities"] == True
assert spec_out["acceptance"]["strictBehaviors"] == False
assert spec_out["project"]["projectId"] == "p-1"
ok("assemble: modify mode defaults")

# --- code_assemble: create mode ---
r = asm(spec_json=spec_in, project_id="")
spec_out = json.loads(r["spec_json"])
assert spec_out["mode"] == "create"
assert "projectId" not in spec_out["project"]
ok("assemble: create mode")

print(f"\n{passed} passed, {len(errors)} failed")
sys.exit(1 if errors else 0)
