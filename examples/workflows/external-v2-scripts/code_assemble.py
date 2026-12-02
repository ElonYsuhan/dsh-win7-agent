import json

def _normalize_geo_params(params):
    '''Normalize flat geo keys to nested objects for preset behaviors.

    Converts:
    - fromLon/fromLat/fromAlt to from: {lon, lat, alt?}
    - toLon/toLat/toAlt to to: {lon, lat, alt?}
    - points entries with pointLon/pointLat to {lon, lat, alt?}

    Keeps unrelated params (radius, periodSeconds, etc.) untouched.
    '''
    if not isinstance(params, dict):
        return params

    result = dict(params)

    # Normalize from* flat keys
    if "fromLon" in result or "fromLat" in result:
        from_obj = {}
        if "fromLon" in result:
            from_obj["lon"] = result.pop("fromLon")
        if "fromLat" in result:
            from_obj["lat"] = result.pop("fromLat")
        if "fromAlt" in result:
            from_obj["alt"] = result.pop("fromAlt")
        if from_obj:
            result["from"] = from_obj

    # Normalize to* flat keys
    if "toLon" in result or "toLat" in result:
        to_obj = {}
        if "toLon" in result:
            to_obj["lon"] = result.pop("toLon")
        if "toLat" in result:
            to_obj["lat"] = result.pop("toLat")
        if "toAlt" in result:
            to_obj["alt"] = result.pop("toAlt")
        if to_obj:
            result["to"] = to_obj

    # Normalize points array entries
    if "points" in result and isinstance(result["points"], list):
        normalized_points = []
        for pt in result["points"]:
            if isinstance(pt, dict):
                # If already has lon/lat, keep as-is
                if "lon" in pt and "lat" in pt:
                    normalized_points.append(pt)
                # If has pointLon/pointLat, normalize
                elif "pointLon" in pt or "pointLat" in pt:
                    pt_obj = {}
                    if "pointLon" in pt:
                        pt_obj["lon"] = pt["pointLon"]
                    if "pointLat" in pt:
                        pt_obj["lat"] = pt["pointLat"]
                    if "pointAlt" in pt:
                        pt_obj["alt"] = pt["pointAlt"]
                    normalized_points.append(pt_obj)
                else:
                    # Keep as-is (might be valid or invalid, let gateway reject)
                    normalized_points.append(pt)
            else:
                normalized_points.append(pt)
        result["points"] = normalized_points

    return result

# Per-kind whitelist of allowed params. Keys not in the whitelist are silently
# dropped before being frozen, so the gate's expectations match what the host
# actually builds (the gateway sanitizer drops the same keys).
# targetKey is preserved for communication/data-flow; the gateway maps it to
# targetEntityId at deploy time.
_PRESET_PARAM_WHITELIST = {
    "translate": {"from", "to"},
    "path": {"points"},
    "rotate": {"startHeading", "deltaHeading", "pitch", "roll"},
    "orbit": {"anchor", "altitude", "inclination"},
    "ballistic": {"anchor", "to", "apex"},
    "explosion": {"anchor", "radius", "style", "intensity"},
    "interference": {"anchor", "radius"},
    "range-ring": {"radius", "width", "color", "useRealTime"},
    "ripple": {"color", "radius", "periodSeconds", "width", "useRealTime"},
    "signal": {"color", "radius", "periodSeconds", "width", "useRealTime"},
    "region": {"color", "radius", "periodSeconds", "width", "sides", "useRealTime"},
    "scan": {"color", "radius", "periodSeconds", "width", "sweepAngle", "direction", "useRealTime"},
    "communication": {"color", "width", "targetKey", "useRealTime"},
    "data-flow": {"color", "periodSeconds", "width", "targetKey", "direction", "useRealTime"},
    "state": {"color", "periodSeconds", "text", "useRealTime"},
}

def _sanitize_preset_params(kind, params):
    '''Drop params the kind does not support; keep targetKey for comm/data-flow.'''
    if not isinstance(params, dict):
        return params
    allowed = _PRESET_PARAM_WHITELIST.get(kind)
    if allowed is None:
        return dict(params)
    return {k: v for k, v in params.items() if k in allowed}

def _normalize_event_behavior(b):
    '''Visibility/state behaviors carry events at the TOP level (schema).
    The LLM sometimes nests them under params; hoist them deterministically.'''
    if not isinstance(b, dict):
        return b
    kind = b.get("kind")
    if kind not in ("visibility", "state"):
        return b
    b_copy = dict(b)
    events = b_copy.get("events")
    if not isinstance(events, list) or not events:
        params = b_copy.get("params")
        if isinstance(params, dict):
            nested = params.get("events")
            if isinstance(nested, list) and nested:
                events = nested
    if not isinstance(events, list) or not events:
        return b_copy  # let the gateway report a precise schema error
    clean = []
    for ev in events:
        if not isinstance(ev, dict):
            continue
        if kind == "visibility":
            if "timeUs" not in ev or "visible" not in ev:
                continue
            clean.append({"timeUs": int(ev["timeUs"]), "visible": bool(ev["visible"])})
        else:
            clean.append(dict(ev))
    if not clean:
        return b_copy
    return {"key": b_copy.get("key"), "entityKey": b_copy.get("entityKey"),
            "kind": kind, "events": clean}

def _clamp_camera_alt(value):
    try:
        alt = float(value)
    except (TypeError, ValueError):
        return 8000
    return max(-1000.0, min(100000.0, alt))

def main(spec_json: str, project_id: str) -> dict:
    # Parse the input spec_json
    parsed = json.loads(spec_json)

    spec_version = "1.0"
    mode = "modify" if project_id else "create"

    project = parsed.get("project", {})
    if not isinstance(project, dict):
        project = {}
    proj_name = project.get("name", "")
    proj_desc = project.get("description", "")

    raw_entities = parsed.get("entities", [])
    if not isinstance(raw_entities, list):
        raw_entities = []

    entities = []
    for i, e in enumerate(raw_entities):
        if not isinstance(e, dict):
            continue
        key = e.get("key", f"e{i+1}")
        role = e.get("role", "unknown")
        name = e.get("name") or f"{role}-{i+1}"
        rq = e.get("resourceQuery", "")
        cat = e.get("category", "")
        lon = e.get("lon", 0)
        lat = e.get("lat", 0)
        alt = e.get("alt", 0)
        aff = e.get("affiliation")
        heading = e.get("heading", 0)
        ent = {
            "key": key, "role": role, "name": name,
            "resourceQuery": rq, "category": cat,
            "placement": {"lon": lon, "lat": lat, "alt": alt},
        }
        if aff is not None:
            ent["affiliation"] = aff
        if heading:
            ent["heading"] = heading
        entities.append(ent)

    camera = parsed.get("camera", {})
    if not isinstance(camera, dict):
        camera = {}
    cam = {
        "lon": camera.get("lon", 0),
        "lat": camera.get("lat", 0),
        "alt": _clamp_camera_alt(camera.get("alt", 8000)),
        "heading": camera.get("heading", 0),
        "pitch": camera.get("pitch", -45),
    }

    spec = {
        "specVersion": spec_version,
        "mode": mode,
        "project": {"name": proj_name, "description": proj_desc},
        "entities": entities,
        "camera": cam,
    }
    if project_id:
        spec["project"]["projectId"] = project_id

    behaviors = parsed.get("behaviors")
    if isinstance(behaviors, list) and behaviors:
        # Normalize and sanitize behavior params for preset kinds
        normalized_behaviors = []
        for b in behaviors:
            if isinstance(b, dict):
                kind = b.get("kind")
                if kind in ("visibility", "state"):
                    normalized_behaviors.append(_normalize_event_behavior(b))
                    continue
                b_copy = dict(b)
                # Normalize params for preset behaviors (not visibility/state)
                if "params" in b_copy:
                    params = _normalize_geo_params(b_copy["params"])
                    # Drop params the kind does not support, so the frozen spec
                    # matches what the gateway will actually build. targetKey is
                    # preserved for communication/data-flow (gateway maps it to
                    # targetEntityId at deploy time).
                    b_copy["params"] = _sanitize_preset_params(kind, params)
                normalized_behaviors.append(b_copy)
            else:
                normalized_behaviors.append(b)
        spec["behaviors"] = normalized_behaviors

    acceptance = parsed.get("acceptance")
    if isinstance(acceptance, dict) and acceptance:
        spec["acceptance"] = dict(acceptance)
    else:
        spec["acceptance"] = {}

    # In modify mode, allow accumulated entities from prior runs in the same
    # project. The gate verifies the spec entities are present and does not
    # fail on extras. strictBehaviors stays off so behavior verification is
    # best-effort.
    if mode == "modify":
        spec["acceptance"].setdefault("allowExtraEntities", True)
        spec["acceptance"].setdefault("strictBehaviors", False)

    region = parsed.get("region")
    if isinstance(region, dict) and region:
        spec["region"] = region

    # Output only the spec_json string (flat)
    return {"spec_json": json.dumps(spec, ensure_ascii=False)}
