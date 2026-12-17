"""Parse production llm-raw-logs for SUBAGENT_REVIEW blocks and summarize."""
import re
import glob
import json

LOG_DIR = "/root/project/knowledge_map/data/default/llm-raw-logs"

CATEGORIES = [
    ("CSS作用域/选择器污染", ["作用域", "裸选择器", "选择器", "#anim-", "样式污染", "CSS"]),
    ("事件未绑定", ["事件", "绑定", "监听", "addEventListener", "onclick", "点击无", "按钮点"]),
    ("JS运行时错误", ["未定义", "undefined", "拼写", "函数未", "JS错误", "运行时"]),
    ("零尺寸容器", ["零尺寸", "尺寸为0", "width", "height", "宽高", "容器.*0"]),
    ("rAF/动画循环", ["requestAnimationFrame", "rAF", "cancelAnimationFrame", "动画循环"]),
    ("Canvas尺寸", ["canvas"]),
    ("选项重复", ["选项重复", "重复选项"]),
    ("data-answer不一致", ["data-answer"]),
    ("LaTeX公式", ["LaTeX", "latex", "frac", "公式"]),
    ("提交按钮/判分逻辑", ["提交按钮", "checkAnswers", "判分", "submit"]),
    ("考试核心函数保护", ["核心函数", "postToHost", "evaluateAnswers", "覆盖"]),
    ("中英混用", ["混用", "英文", "where", "case"]),
    ("IIFE/全局污染", ["IIFE", "全局"]),
    ("题目与知识点不匹配", ["不匹配", "知识点", "偏离主题"]),
    ("解析问题", ["解析"]),
    ("阅读理解不一致", ["阅读理解", "文章内容"]),
]

files = sorted(glob.glob(LOG_DIR + "/*.log"))
reviews = []
for f in files:
    try:
        text = open(f, encoding="utf-8", errors="replace").read()
    except OSError:
        continue
    blocks = re.split(
        r"(?=^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] \S+)",
        text,
        flags=re.M,
    )
    for b in blocks:
        if "SUBAGENT_REVIEW" not in b[:300]:
            continue
        m = re.search(r"^\[([^\]]+)\]", b)
        ts = m.group(1) if m else "?"
        m = re.search(r"审查类型：([^\s（(]+)", b)
        rtype = m.group(1) if m else "?"
        m = re.search(r"问题描述：(.+)", b)
        problem = (m.group(1).strip()[:160] if m else "")
        m = re.search(r"节点ID：(\S+)", b)
        node_id = m.group(1) if m else ""
        m = re.search(r"RESPONSE \(finish_reason: (\S+?), duration: (\d+)ms\)", b)
        finish = m.group(1) if m else "?"
        dur = int(m.group(2)) if m else -1
        m = re.search(r"Input: (\d+) tokens", b)
        tok_in = int(m.group(1)) if m else -1
        m = re.search(r"Output: (\d+) tokens", b)
        tok_out = int(m.group(1)) if m else -1
        m = re.search(r"\[PER-STEP TIMING\] \((\d+) steps\)", b)
        nsteps = int(m.group(1)) if m else -1
        step_rows = re.findall(
            r"^\s+(\d+) \|\s+(\d+) \|\s+(\d+) \|\s+(\d+) \|\s+(\d+)", b, flags=re.M
        )
        max_connect = max((int(r[1]) for r in step_rows), default=-1)
        sum_llm = sum((int(r[3]) for r in step_rows), 0)
        sum_tool = sum((int(r[4]) for r in step_rows), 0)
        tools = re.findall(r"^\s+\d+\. (\w+) \(call_", b, flags=re.M)
        # search_html args: query / max_matches / context_lines per call
        search_args = []
        for sm in re.finditer(
            r"^\s+\d+\. search_html \(call_\S+\)\s*\n\s+(\{.*?\n\s+\})",
            b,
            flags=re.M | re.S,
        ):
            try:
                a = json.loads(sm.group(1))
                search_args.append(
                    {
                        "q": str(a.get("query", ""))[:40],
                        "max": a.get("max_matches", 5),
                        "ctx": a.get("context_lines", 5),
                    }
                )
            except (ValueError, AttributeError):
                pass
        read_args = []
        for rm in re.finditer(
            r"^\s+\d+\. read_html_range \(call_\S+\)\s*\n\s+(\{.*?\n\s+\})",
            b,
            flags=re.M | re.S,
        ):
            try:
                a = json.loads(rm.group(1))
                s = int(a.get("start_line", 0))
                e = int(a.get("end_line", 0))
                read_args.append({"span": e - s + 1 if e >= s else 0})
            except (ValueError, AttributeError):
                pass
        # verdict: look in [TEXT] section only
        tm = re.search(r"\[TEXT\]\n(.*?)\n\[TOOL CALLS\]", b, flags=re.S)
        text_sec = tm.group(1).strip() if tm else ""
        if "审核发现" in text_sec:
            verdict = "issues"
        elif "审核通过" in text_sec:
            verdict = "passed"
        elif len(text_sec) < 50:
            verdict = "steps-exhausted" if finish != "stop" else "empty-text"
        else:
            verdict = "unknown"
        # issue excerpt: from 审核发现/发现的问题, cap 800 chars
        excerpt = ""
        im = re.search(r"(审核发现.{0,800})", text_sec, flags=re.S)
        if im:
            excerpt = re.sub(r"\s+", " ", im.group(1)).strip()[:600]
        text_tail = re.sub(r"\s+", " ", text_sec[-400:]).strip() if text_sec else ""
        cats = []
        hay = text_sec
        for name, kws in CATEGORIES:
            for kw in kws:
                if kw in hay:
                    cats.append(name)
                    break
        reviews.append(
            {
                "ts": ts,
                "file": f.split("/")[-1][:60],
                "type": rtype,
                "node": node_id,
                "problem": problem,
                "verdict": verdict,
                "cats": cats,
                "excerpt": excerpt,
                "text_tail": text_tail,
                "text_len": len(text_sec),
                "edits": sum(1 for t in tools if t == "edit_html"),
                "search_args": search_args,
                "read_args": read_args,
                "steps": nsteps,
                "dur_ms": dur,
                "in_tok": tok_in,
                "out_tok": tok_out,
                "tools": tools,
                "max_connect_ms": max_connect,
                "llm_ms": sum_llm,
                "tool_ms": sum_tool,
                "finish": finish,
            }
        )

reviews.sort(key=lambda r: r["ts"])

# Aggregates
total = len(reviews)
passed = sum(1 for r in reviews if r["verdict"] == "passed")
issues = sum(1 for r in reviews if r["verdict"] == "issues")
by_verdict = {}
for r in reviews:
    by_verdict[r["verdict"]] = by_verdict.get(r["verdict"], 0) + 1
by_finish = {}
for r in reviews:
    by_finish[r["finish"]] = by_finish.get(r["finish"], 0) + 1
by_type = {}
for r in reviews:
    by_type.setdefault(r["type"], {"n": 0, "passed": 0, "issues": 0})
    by_type[r["type"]]["n"] += 1
    if r["verdict"] in ("passed", "issues"):
        by_type[r["type"]][r["verdict"]] += 1
by_month = {}
for r in reviews:
    mk = r["ts"][:7]
    by_month.setdefault(mk, {"n": 0, "passed": 0, "issues": 0})
    by_month[mk]["n"] += 1
    if r["verdict"] in ("passed", "issues"):
        by_month[mk][r["verdict"]] += 1
cat_count = {}
for r in reviews:
    if r["verdict"] != "issues":
        continue
    for c in r["cats"]:
        cat_count[c] = cat_count.get(c, 0) + 1
durs = sorted(r["dur_ms"] for r in reviews if r["dur_ms"] >= 0)
ins = sorted(r["in_tok"] for r in reviews if r["in_tok"] >= 0)
stps = [r["steps"] for r in reviews if r["steps"] >= 0]


def pct(a, p):
    if not a:
        return -1
    i = min(len(a) - 1, int(len(a) * p))
    return a[i]


out = {
    "total": total,
    "passed": passed,
    "issues": issues,
    "by_verdict": by_verdict,
    "by_finish": by_finish,
    "by_type": by_type,
    "by_month": by_month,
    "issue_categories": dict(sorted(cat_count.items(), key=lambda x: -x[1])),
    "duration_ms": {"p50": pct(durs, 0.5), "p90": pct(durs, 0.9), "max": max(durs) if durs else -1},
    "input_tokens": {"p50": pct(ins, 0.5), "p90": pct(ins, 0.9), "max": max(ins) if ins else -1},
    "steps": {"all": stps},
    "reviews": reviews,
}
print(json.dumps(out, ensure_ascii=False, indent=1))
