import json
import ast

def _extract_balanced(text):
    start = -1
    depth = 0
    in_str = False
    esc = False
    for i, ch in enumerate(text):
        if esc:
            esc = False
            continue
        if ch == '\\':
            if in_str:
                esc = True
            continue
        if ch == '"':
            in_str = not in_str
            continue
        if in_str:
            continue
        if ch == '{':
            if depth == 0:
                start = i
            depth += 1
        elif ch == '}':
            depth -= 1
            if depth == 0 and start >= 0:
                return text[start:i+1]
    return None

def _repair_unescaped_quotes(text):
    '''Escape stray double quotes inside JSON strings (LLM often copies a
    catalog name with quotes, e.g. 台湾“剑羚” -> 台湾"剑羚", which breaks JSON).
    A quote is treated as a closing quote only when followed by : , } ] or EOF.'''
    out = []
    in_str = False
    esc = False
    n = len(text)
    i = 0
    while i < n:
        ch = text[i]
        if esc:
            out.append(ch)
            esc = False
            i += 1
            continue
        if ch == '\\':
            out.append(ch)
            esc = True
            i += 1
            continue
        if ch == '"':
            if not in_str:
                in_str = True
                out.append(ch)
                i += 1
                continue
            j = i + 1
            while j < n and text[j] in ' \t\r\n':
                j += 1
            if j >= n or text[j] in ':,}]':
                in_str = False
                out.append(ch)
            else:
                out.append('\\"')
            i += 1
            continue
        out.append(ch)
        i += 1
    return ''.join(out)

def main(llm_output: str) -> dict:
    raw = llm_output.strip()

    # 1) try direct json.loads
    try:
        obj = json.loads(raw)
        if isinstance(obj, dict):
            return {"spec_json": json.dumps(obj, ensure_ascii=False), "llm_text": raw[:800]}
    except (json.JSONDecodeError, ValueError):
        pass

    # 2) strip ```json fences
    text = raw
    if text.startswith("```json"):
        text = text[7:]
    elif text.startswith("```"):
        text = text[3:]
    if text.endswith("```"):
        text = text[:-3]
    text = text.strip()

    # Repair stray unescaped double quotes inside string values before parsing
    text = _repair_unescaped_quotes(text)

    # Also strip <think>...</think> blocks (Qwen thinking tags)
    import re as _re
    text = _re.sub(r'<think>[\s\S]*?</think>', '', text).strip()
    # Strip unclosed <think> tail (no closing tag)
    think_open = text.find('<think>')
    if think_open >= 0:
        text = text[:think_open].strip()

    try:
        obj = json.loads(text)
        if isinstance(obj, dict):
            return {"spec_json": json.dumps(obj, ensure_ascii=False), "llm_text": raw[:800]}
    except (json.JSONDecodeError, ValueError):
        pass

    # 3) balanced-brace extraction
    extracted = _extract_balanced(text)
    if extracted:
        try:
            obj = json.loads(extracted)
            if isinstance(obj, dict):
                return {"spec_json": json.dumps(obj, ensure_ascii=False), "llm_text": raw[:800]}
        except (json.JSONDecodeError, ValueError):
            pass

    # 4) ast.literal_eval fallback (Python single-quoted dicts)
    candidate = extracted or text
    try:
        obj = ast.literal_eval(candidate)
        if isinstance(obj, dict):
            return {"spec_json": json.dumps(obj, ensure_ascii=False), "llm_text": raw[:800]}
    except (ValueError, SyntaxError):
        pass

    raise ValueError(f"LLM output is not valid JSON. Raw (first 800 chars): {raw[:800]}")
