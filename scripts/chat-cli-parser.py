#!/usr/bin/env python3
"""Parse SSE events from KnowledgeWorld Agent chat and print structured summary."""
import sys, json, time

# Must be defined before use in tool_call_start handler below
SILENT_TOOLS = {"record_progress", "search_nodes", "get_node", "update_mastery", "search_html", "read_html_range", "explore_html"}

start_time = time.time()
text_parts = []
tool_calls = []
step_timings = []
errors = []
done_data = None

for line in sys.stdin:
    line = line.strip()
    if not line.startswith("data: "):
        continue
    try:
        d = json.loads(line[6:])
    except Exception:
        continue

    t = d.get("type", "")

    if t == "text":
        text_parts.append(d.get("content", ""))

    elif t == "tool_call_start":
        tool_calls.append({
            "name": d.get("tool_name", "?"),
            "call_id": d.get("call_id", "?"),
            "args_preview": json.dumps(d.get("args", {}), ensure_ascii=False)[:150],
            "silent": d.get("tool_name", "?") in SILENT_TOOLS,
        })

    elif t == "tool_call_end":
        tool_name = d.get("tool_name", "?")
        result = d.get("result", "")
        for tc in reversed(tool_calls):
            if tc["name"] == tool_name and "result" not in tc:
                tc["result"] = str(result)[:200]
                break

    elif t == "step_timing":
        step_timings.append({
            "step": d.get("step_number", "?"),
            "duration_ms": d.get("duration_ms", 0),
            "tokens": d.get("usage", {}).get("total_tokens", "?"),
            "finish": d.get("finish_reason", "?"),
        })

    elif t == "error":
        err_type = d.get("errorType", "?")
        err_content = d.get("content", "")
        errors.append(f"{err_type}: {err_content}")

    elif t == "done":
        done_data = d

elapsed = time.time() - start_time

print("=" * 60)
print(f"RESULT (elapsed: {elapsed:.1f}s)")
print("=" * 60)

if errors:
    print("\nERRORS:")
    for e in errors:
        print(f"  {e}")

print(f"\nSteps: {len(step_timings)}")
for st in step_timings:
    finish = st["finish"]
    finish_icon = "OK" if finish == "tool-calls" else "STOP" if finish == "stop" else "FAIL"
    step_num = st["step"]
    dur = st["duration_ms"]
    tok = st["tokens"]
    print(f"  [{finish_icon}] Step {step_num}: {dur}ms, tokens={tok}, finish={finish}")

print(f"\nTool calls: {len(tool_calls)}")
for tc in tool_calls:
    name = tc["name"]
    args_preview = tc.get("args_preview", "")[:80]
    result_str = tc.get("result", "")
    is_silent = name in SILENT_TOOLS
    result_icon = "OK" if "success" in result_str else "ERR" if "error" in result_str.lower() or "reject" in result_str.lower() else "---"
    silent_tag = " [silent]" if is_silent else ""
    print(f"  [{result_icon}]{silent_tag} {name}: {args_preview}")
    if "result" in tc:
        print(f"     -> {result_str[:120]}")

# Check for the key problem pattern
read_only_tools = {"search_html", "read_html_range", "explore_html", "get_node", "search_nodes"}
write_tools = {"edit_html", "create_intro_page", "update_node", "delete_node"}
called_tools = {tc["name"] for tc in tool_calls}
has_write = bool(called_tools & write_tools)
has_read = bool(called_tools & read_only_tools)

if has_read and not has_write:
    print("\n*** PATTERN DETECTED: Agent only used READ tools, never called WRITE tools! ***")
    print("   This is the classic reasoning-model failure mode.")
    print("   The LLM thinks about editing but never actually calls edit_html.")

if any(st["finish"] == "other" for st in step_timings):
    print("\n*** FINISH_REASON=OTHER detected! ***")
    print("   This typically means the reasoning model exhausted its output budget")
    print("   during the thinking phase, producing no text or tool calls.")

text_content = "".join(text_parts)
if text_content:
    print(f"\nAgent text ({len(text_content)} chars):")
    preview = text_content[:500]
    print(f"  {preview}")
    if len(text_content) > 500:
        print(f"  ... ({len(text_content) - 500} more chars)")

if done_data:
    updated = done_data.get("updated_nodes")
    trace = done_data.get("trace_id")
    print(f"\nDone: updated_nodes={updated}, trace_id={trace}")
else:
    print("\nStream ended without done event (likely timeout or error)")
print("=" * 60)
