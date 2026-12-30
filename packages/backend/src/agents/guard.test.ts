import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { guardCreateNode, guardUpdateStatus, guardGeneral, guardForTool, guardMergeNodes, guardCombinePages, guardAddIntermediateNode, guardUpdateNode, checkHtmlMathNotation, extractSubjectFromNodeId, checkDomainMismatch } from "./guard.js";
import { guardConfig } from "./guard-config.js";
import type { GuardContext, SessionToolCall } from "./guard.js";

function makeCtx(toolCalls: Partial<SessionToolCall>[] = []): GuardContext {
  return {
    userId: "user1",
    traceId: "t_test",
    sessionToolCalls: toolCalls.map((t) => ({
      tool_name: t.tool_name ?? "create_node",
      args: t.args ?? {},
      result: t.result ?? "success",
      timestamp: new Date().toISOString(),
    })),
  };
}

describe("Guard", () => {
  describe("guardCreateNode", () => {
    it("allows create_node when 0 created in trace", async () => {
      const ctx = makeCtx();
      const result = await guardCreateNode(
        { node_id: "math-fraction", node_label: "分数", parent_id: "math" },
        ctx
      );
      assert.equal(result.allowed, true);
    });

    it("blocks create_node when CREATE_NODE_LIMIT already created in trace", async () => {
      // 上限从配置读（2026-11-04 部署上调 30→500），避免测试硬编码与 guard.config.ini 漂移
      const limit = guardConfig.nodeLimits.createNodeLimit;
      const toolCalls = Array(limit).fill(0).map((_, i) => ({
        tool_name: "create_node" as const,
        args: { node_id: `math-node-${i}` },
      }));
      const ctx = makeCtx(toolCalls);
      const result = await guardCreateNode(
        { node_id: "math-f", node_label: "F", parent_id: "math" },
        ctx
      );
      assert.equal(result.allowed, false);
      assert.ok(result.reason?.includes(`${limit}个节点`));
      assert.ok(result.reason?.includes("继续"));
    });

    it("allows create_node when below CREATE_NODE_LIMIT in trace", async () => {
      const toolCalls = Array(guardConfig.nodeLimits.createNodeLimit - 1).fill(0).map((_, i) => ({
        tool_name: "create_node" as const,
        args: { node_id: `math-node-${i}` },
      }));
      const ctx = makeCtx(toolCalls);
      const result = await guardCreateNode(
        { node_id: "math-f", node_label: "F", parent_id: "math" },
        ctx
      );
      assert.equal(result.allowed, true);
    });

    it("blocks create_node when parent is deeply nested (50+ segments)", async () => {
      const ctx = makeCtx();
      const deepParentId = Array(50).fill("a").join("-");
      const result = await guardCreateNode(
        { node_id: "a-deep-child", node_label: "深节点", parent_id: deepParentId },
        ctx
      );
      assert.equal(result.allowed, false);
      assert.ok(result.reason?.includes("够深"));
    });

    it("allows create_node when parent is 3 segments deep", async () => {
      const ctx = makeCtx();
      const result = await guardCreateNode(
        { node_id: "math-fraction-add-sub", node_label: "加法", parent_id: "math-fraction-add" },
        ctx
      );
      assert.equal(result.allowed, true);
    });
  });

  describe("guardUpdateStatus", () => {
    it("allows all status transitions (status system not yet finalized)", async () => {
      const ctx = makeCtx();
      const result = await guardUpdateStatus(
        { node_id: "math-fraction", new_status: "mastered" },
        ctx
      );
      assert.equal(result.allowed, true);
    });

    it("allows mastered transition without quiz_result", async () => {
      const ctx = makeCtx();
      const result = await guardUpdateStatus(
        { node_id: "math-fraction", new_status: "mastered" },
        ctx
      );
      assert.equal(result.allowed, true);
    });
  });

  describe("guardGeneral", () => {
    it("allows normal content", () => {
      const result = guardGeneral({ node_label: "分数" }, makeCtx());
      assert.equal(result.allowed, true);
    });

    it("blocks sensitive content", () => {
      const result = guardGeneral({ node_label: "暴力内容" }, makeCtx());
      assert.equal(result.allowed, false);
      assert.ok(result.reason?.includes("不适宜"));
    });
  });

  describe("guardForTool", () => {
    it("dispatches to guardCreateNode for create_node", async () => {
      const toolCalls = Array(guardConfig.nodeLimits.createNodeLimit).fill(0).map((_, i) => ({
        tool_name: "create_node" as const,
        args: { node_id: `node-${i}` },
      }));
      const ctx = makeCtx(toolCalls);
      const result = await guardForTool("create_node", { node_id: "f", parent_id: "math" }, ctx);
      assert.equal(result.allowed, false);
    });

    it("allows update_status (status system not yet finalized)", async () => {
      const ctx = makeCtx();
      const result = await guardForTool("update_status", { node_id: "x", new_status: "mastered" }, ctx);
      assert.equal(result.allowed, true);
    });

    it("returns allowed for tools without specific guards", async () => {
      const ctx = makeCtx();
      const result = await guardForTool("search_nodes", {}, ctx);
      assert.equal(result.allowed, true);
    });
  });

  describe("guardCreateNode with node_type depth exemption", () => {
    it("allows page:intro node even with deep parent", async () => {
      const ctx = makeCtx();
      const deepParentId = Array(50).fill("a").join("-");
      const result = await guardCreateNode(
        { node_id: "a-deep-intro", node_label: "深介绍", parent_id: deepParentId, node_type: "page:intro" },
        ctx
      );
      assert.equal(result.allowed, true);
    });

    it("blocks knowledge node with deep parent", async () => {
      const ctx = makeCtx();
      const deepParentId = Array(50).fill("a").join("-");
      const result = await guardCreateNode(
        { node_id: "a-deep-child", node_label: "深节点", parent_id: deepParentId, node_type: "knowledge" },
        ctx
      );
      assert.equal(result.allowed, false);
    });
  });

  describe("guardMergeNodes", () => {
    it("allows 2-30 nodes", async () => {
      const ctx = makeCtx();
      const result = await guardMergeNodes(
        { node_ids: ["a", "b"], merged_node_id: "ab", merged_node_label: "AB" },
        ctx
      );
      assert.equal(result.allowed, true);
    });

    it("blocks less than 2 nodes", async () => {
      const ctx = makeCtx();
      const result = await guardMergeNodes(
        { node_ids: ["a"], merged_node_id: "a", merged_node_label: "A" },
        ctx
      );
      assert.equal(result.allowed, false);
      assert.ok(result.reason?.includes("至少需要2"));
    });

    it("blocks more than maxMergeNodes (30)", async () => {
      const ctx = makeCtx();
      const result = await guardMergeNodes(
        { node_ids: Array(31).fill("a").map((_, i) => `node-${i}`), merged_node_id: "merged", merged_node_label: "Merged" },
        ctx
      );
      assert.equal(result.allowed, false);
      assert.ok(result.reason?.includes("最多合并30"));
    });
  });

  describe("guardAddIntermediateNode", () => {
    it("allows 2-100 children", async () => {
      const ctx = makeCtx();
      const result = await guardAddIntermediateNode(
        { parent_id: "math", child_ids: ["a", "b"], intermediate_node_id: "ab", intermediate_node_label: "AB" },
        ctx
      );
      assert.equal(result.allowed, true);
    });

    it("blocks less than 2 children", async () => {
      const ctx = makeCtx();
      const result = await guardAddIntermediateNode(
        { parent_id: "math", child_ids: ["a"], intermediate_node_id: "a", intermediate_node_label: "A" },
        ctx
      );
      assert.equal(result.allowed, false);
      assert.ok(result.reason?.includes("至少需要2"));
    });

    it("blocks more than maxIntermediateChildren (100)", async () => {
      const ctx = makeCtx();
      const result = await guardAddIntermediateNode(
        { parent_id: "math", child_ids: Array(101).fill("a").map((_, i) => `child-${i}`), intermediate_node_id: "group", intermediate_node_label: "Group" },
        ctx
      );
      assert.equal(result.allowed, false);
      assert.ok(result.reason?.includes("最多移动100"));
    });
  });

  describe("checkHtmlMathNotation", () => {
    it("returns null for clean HTML without Unicode math", () => {
      const result = checkHtmlMathNotation("<p>Use $x^2 - 5x + 6 = 0$ for the equation.</p>");
      assert.equal(result, null);
    });

    it("returns null for undefined html", () => {
      const result = checkHtmlMathNotation(undefined);
      assert.equal(result, null);
    });

    it("returns null for empty string", () => {
      const result = checkHtmlMathNotation("");
      assert.equal(result, null);
    });

    it("detects Unicode superscript ²", () => {
      const result = checkHtmlMathNotation("<p>x² + 1 = 0</p>");
      assert.notEqual(result, null);
      assert.equal(result!.allowed, false);
      assert.ok(result!.reason?.includes("²"));
      assert.ok(result!.reason?.includes("$x^2$"));
    });

    it("detects Unicode square root √", () => {
      const result = checkHtmlMathNotation("<p>√Δ = b² - 4ac</p>");
      assert.notEqual(result, null);
      assert.equal(result!.allowed, false);
      assert.ok(result!.reason?.includes("\\sqrt"));
      assert.ok(result!.reason?.includes("LaTeX"));
    });

    it("detects Unicode ± and suggests \\pm", () => {
      const result = checkHtmlMathNotation("<p>x = (-b ± √Δ) / 2a</p>");
      assert.notEqual(result, null);
      assert.ok(result!.reason?.includes("\\pm"));
      assert.ok(result!.reason?.includes("\\sqrt"));
    });

    it("detects Greek letter Δ", () => {
      const result = checkHtmlMathNotation("<p>判别式Δ = b² - 4ac</p>");
      assert.notEqual(result, null);
      assert.ok(result!.reason?.includes("\\Delta"));
    });

    it("detects Unicode subscript digits", () => {
      const result = checkHtmlMathNotation("<p>x₁ + x₂ = 5</p>");
      assert.notEqual(result, null);
      assert.ok(result!.reason?.includes("x_1"));
      assert.ok(result!.reason?.includes("x_2"));
    });

    it("detects × and ÷ symbols", () => {
      const result = checkHtmlMathNotation("<p>3 × 4 = 12, 12 ÷ 3 = 4</p>");
      assert.notEqual(result, null);
      assert.ok(result!.reason?.includes("\\times"));
      assert.ok(result!.reason?.includes("\\div"));
    });

    it("provides specific fix suggestions for each detected symbol", () => {
      const html = "<p>x² + 2x₁ - Δ = 0, √4 = ±2</p>";
      const result = checkHtmlMathNotation(html);
      assert.notEqual(result, null);
      assert.ok(result!.reason!.includes("²"));
      assert.ok(result!.reason!.includes("√"));
      assert.ok(result!.reason!.includes("±"));
      assert.ok(result!.reason!.includes("Δ"));
      assert.ok(result!.reason!.includes("₁"));
    });

    it("does NOT detect ∞ (infinity symbol) — missing from pattern", () => {
      const result = checkHtmlMathNotation("<p>期望 = ∞</p>");
      // ∞ is not yet in UNICODE_MATH_PATTERN — after fix this should be blocked
      assert.notEqual(result, null);
      assert.equal(result!.allowed, false);
      assert.ok(result!.reason?.includes("\\infty"));
    });

    it("does NOT detect ≠ (not equal) — missing from pattern", () => {
      const result = checkHtmlMathNotation("<p>方差为零 ≠ 不随机</p>");
      // ≠ is not yet in UNICODE_MATH_PATTERN — after fix this should be blocked
      assert.notEqual(result, null);
      assert.equal(result!.allowed, false);
      assert.ok(result!.reason?.includes("\\neq"));
    });

    it("does NOT detect ≈ (approximately equal) — missing from pattern", () => {
      const result = checkHtmlMathNotation("<p>方差≈2.92</p>");
      // ≈ is not yet in UNICODE_MATH_PATTERN — after fix this should be blocked
      assert.notEqual(result, null);
      assert.equal(result!.allowed, false);
      assert.ok(result!.reason?.includes("\\approx"));
    });

    it("does NOT detect ⋯ (midline ellipsis) — missing from pattern", () => {
      const result = checkHtmlMathNotation("<p>1 + 1 + 1 + ⋯</p>");
      // ⋯ is not yet in UNICODE_MATH_PATTERN — after fix this should be blocked
      assert.notEqual(result, null);
      assert.equal(result!.allowed, false);
      assert.ok(result!.reason?.includes("\\cdots"));
    });

    it("blocks Unicode √ in button text (must use LaTeX)", () => {
      const result = checkHtmlMathNotation("<button>√4 = ?</button>");
      assert.notEqual(result, null);
      assert.equal(result!.allowed, false);
      assert.ok(result!.reason?.includes("\\sqrt"));
    });

    it("blocks Unicode √ inside <script> JS string (full-text check)", () => {
      const result = checkHtmlMathNotation("<script>r.innerHTML='√4=?'</script>");
      assert.notEqual(result, null);
      assert.equal(result!.allowed, false);
      assert.ok(result!.reason?.includes("\\sqrt"));
    });

    it("blocks Unicode × inside <svg><text> (must use LaTeX)", () => {
      const result = checkHtmlMathNotation("<svg><text>面积 = 5 × 3 = 15</text></svg>");
      assert.notEqual(result, null);
      assert.equal(result!.allowed, false);
      assert.ok(result!.reason?.includes("\\times"));
    });

    it("blocks bare sqrt plaintext in <script> (missing backslash)", () => {
      const result = checkHtmlMathNotation("<script>r.innerHTML='sqrt4=2'</script>");
      assert.notEqual(result, null);
      assert.equal(result!.allowed, false);
      assert.ok(result!.reason?.includes("sqrt"));
    });

    it("blocks bare $sqrt{}$ missing backslash", () => {
      const result = checkHtmlMathNotation("<p>$sqrt{4}=?$</p>");
      assert.notEqual(result, null);
      assert.equal(result!.allowed, false);
      assert.ok(result!.reason?.includes("sqrt"));
    });

    it("allows Math.sqrt JS code (not bare sqrt)", () => {
      const result = checkHtmlMathNotation("<script>var d = Math.sqrt(x);</script>");
      assert.equal(result, null);
    });

    it("allows sqrtVal identifier (trailing letter = code, not math)", () => {
      const result = checkHtmlMathNotation("<script>var sqrtVal = 4;</script>");
      assert.equal(result, null);
    });

    it("allows sqrt.js filename (trailing dot = path, not math)", () => {
      const result = checkHtmlMathNotation('<script src="sqrt.js"></script>');
      assert.equal(result, null);
    });

    it("allows LaTeX \\(\\sqrt{}\\) in JS string", () => {
      const result = checkHtmlMathNotation("<script>r.innerHTML='\\(\\sqrt{4}=2\\)'</script>");
      assert.equal(result, null);
    });
  });

  describe("guardCreateNode with HTML math check", () => {
    it("blocks create_node with Unicode math in html", async () => {
      const ctx = makeCtx();
      const result = await guardCreateNode(
        { node_id: "math-qe", node_label: "方程", parent_id: "math", html: "<p>x² + 1 = 0</p>" },
        ctx
      );
      assert.equal(result.allowed, false);
      assert.ok(result.reason?.includes("LaTeX"));
    });

    it("allows create_node with LaTeX in html", async () => {
      const ctx = makeCtx();
      const result = await guardCreateNode(
        { node_id: "math-qe", node_label: "方程", parent_id: "math", html: "<p>$x^2 + 1 = 0$</p>" },
        ctx
      );
      assert.equal(result.allowed, true);
    });
  });

  describe("guardForTool: edit_html should block Unicode math in new_string", () => {
    it("blocks edit_html with ∞ in new_string", async () => {
      const ctx = makeCtx();
      const result = await guardForTool("edit_html", {
        node_id: "math-expectation-intro",
        old_string: "<p>old</p>",
        new_string: "<p>理论期望 = ∞，实际赚不到！</p>",
      }, ctx);
      assert.equal(result.allowed, false);
      assert.ok(result.reason?.includes("LaTeX"));
    });

    it("blocks edit_html with ≠ in new_string", async () => {
      const ctx = makeCtx();
      const result = await guardForTool("edit_html", {
        node_id: "math-expectation-intro",
        old_string: "<p>old</p>",
        new_string: "<p>方差为零 ≠ 不随机</p>",
      }, ctx);
      assert.equal(result.allowed, false);
      assert.ok(result.reason?.includes("LaTeX"));
    });

    it("blocks edit_html with ≈ in new_string", async () => {
      const ctx = makeCtx();
      const result = await guardForTool("edit_html", {
        node_id: "math-stats",
        old_string: "<p>old</p>",
        new_string: "<p>正常骰子方差≈2.92</p>",
      }, ctx);
      assert.equal(result.allowed, false);
      assert.ok(result.reason?.includes("LaTeX"));
    });

    it("blocks edit_html with ⋯ in new_string", async () => {
      const ctx = makeCtx();
      const result = await guardForTool("edit_html", {
        node_id: "math-series",
        old_string: "<p>old</p>",
        new_string: "<p>1 + 1 + 1 + ⋯ = ∞</p>",
      }, ctx);
      assert.equal(result.allowed, false);
      assert.ok(result.reason?.includes("LaTeX"));
    });

    it("allows edit_html with LaTeX math in new_string", async () => {
      const ctx = makeCtx();
      const result = await guardForTool("edit_html", {
        node_id: "math-expectation-intro",
        old_string: "<p>old</p>",
        new_string: "<p>理论期望 $= \\infty$，实际赚不到！</p>",
      }, ctx);
      assert.equal(result.allowed, true);
    });

    it("allows edit_html with no math content in new_string", async () => {
      const ctx = makeCtx();
      const result = await guardForTool("edit_html", {
        node_id: "math-intro",
        old_string: "<p>old</p>",
        new_string: "<p>这是一段纯文字内容，没有任何数学符号。</p>",
      }, ctx);
      assert.equal(result.allowed, true);
    });

    it("blocks edit_html with bare sqrt plaintext in new_string", async () => {
      const ctx = makeCtx();
      const result = await guardForTool("edit_html", {
        node_id: "math-quiz",
        old_string: "<button>old</button>",
        new_string: "<button>sqrt4 = ?</button>",
      }, ctx);
      assert.equal(result.allowed, false);
      assert.ok(result.reason?.includes("sqrt"));
    });

    it("allows edit_html with Math.sqrt JS code in new_string", async () => {
      const ctx = makeCtx();
      const result = await guardForTool("edit_html", {
        node_id: "math-viz",
        old_string: "<p>old</p>",
        new_string: "<script>var d = Math.sqrt(x);</script>",
      }, ctx);
      assert.equal(result.allowed, true);
    });
  });

  describe("guardUpdateNode with HTML math check", () => {
    it("blocks update_node with Unicode math in html", async () => {
      const ctx = makeCtx();
      const result = await guardUpdateNode(
        { node_id: "math-qe", html: "<p>√Δ = b² - 4ac</p>" },
        ctx
      );
      assert.equal(result.allowed, false);
      assert.ok(result.reason?.includes("LaTeX"));
    });

    it("allows update_node with LaTeX in html", async () => {
      const ctx = makeCtx();
      const result = await guardUpdateNode(
        { node_id: "math-qe", html: "<p>$\\sqrt{\\Delta} = b^2 - 4ac$</p>" },
        ctx
      );
      assert.equal(result.allowed, true);
    });
  });

  // ========================================================================
  // Domain mismatch detection (Tier 1: deterministic)
  // ========================================================================

  describe("extractSubjectFromNodeId", () => {
    it("extracts 'math' from 'math-fraction-add'", () => {
      assert.equal(extractSubjectFromNodeId("math-fraction-add"), "math");
    });

    it("extracts 'english' from 'english'", () => {
      assert.equal(extractSubjectFromNodeId("english"), "english");
    });

    it("extracts 'root' from 'root'", () => {
      assert.equal(extractSubjectFromNodeId("root"), "root");
    });

    it("extracts 'science' from 'science-physics'", () => {
      assert.equal(extractSubjectFromNodeId("science-physics"), "science");
    });
  });

  describe("checkDomainMismatch", () => {
    it("allows same-subject placement (english-grammar under english)", () => {
      const result = checkDomainMismatch("english-grammar", "英语语法", "english", null);
      assert.equal(result.verdict, "allow");
    });

    it("allows same-subject deep placement (math-fraction-add under math-fraction)", () => {
      const result = checkDomainMismatch("math-fraction-add", "分数加法", "math-fraction", null);
      assert.equal(result.verdict, "allow");
    });

    it("blocks cross-subject placement (english-grammar under math-probability)", () => {
      const result = checkDomainMismatch("english-grammar", "英语语法", "math-probability", null);
      assert.equal(result.verdict, "block");
      assert.ok(result.reason?.includes("英语"));
      assert.ok(result.reason?.includes("数学"));
    });

    it("blocks cross-subject placement (chinese-poetry under science)", () => {
      const result = checkDomainMismatch("chinese-poetry", "古诗", "science", null);
      assert.equal(result.verdict, "block");
      assert.ok(result.reason?.includes("语文"));
      assert.ok(result.reason?.includes("科学"));
    });

    it("allows any placement under root", () => {
      const result = checkDomainMismatch("english-grammar", "英语语法", "root", null);
      assert.equal(result.verdict, "allow");
    });

    it("returns 'uncertain' when label contains different domain keyword (selected node)", () => {
      // Same prefix (math), but label "英语语法" contains "英语" from english domain
      const result = checkDomainMismatch("math-english-study", "英语语法", "math-probability", "math-probability");
      assert.equal(result.verdict, "uncertain");
      assert.ok(result.reason?.includes("英语"));
    });

    it("returns 'allow' when label has different domain keyword but parent is NOT selected node", () => {
      // Same prefix, but parent_id != selectedNodeId → skip keyword check
      const result = checkDomainMismatch("math-english-study", "英语语法", "math-probability", "math-other");
      assert.equal(result.verdict, "allow");
    });

    it("allows placement under a page:note parent (note-* parent, sr-* new node)", () => {
      const noteId = "note-jffiibbefjadeigdbcddbahbagcbfbib";
      const result = checkDomainMismatch(
        "sr-michelson-morley-experiment",
        "迈克耳孙—莫雷实验：假设、预测与零结果",
        noteId,
        noteId,
      );
      assert.equal(result.verdict, "allow");
    });

    it("allows placement under a free-form parent node (new-* parent, math-* new node)", () => {
      const result = checkDomainMismatch("math-fraction-add", "分数加法", "new-node-n2", null);
      assert.equal(result.verdict, "allow");
    });

    it("does not treat an unknown new-node prefix as a subject domain", () => {
      const result = checkDomainMismatch("sr-michelson-morley-experiment", "迈克耳孙—莫雷实验", "math-fraction", null);
      assert.equal(result.verdict, "allow");
    });
  });

  describe("guardCreateNode with domain mismatch check", () => {
    it("blocks cross-subject create_node (english-grammar under math)", async () => {
      const ctx: GuardContext = { ...makeCtx(), selectedNodeId: "math" };
      const result = await guardCreateNode(
        { node_id: "english-grammar", node_label: "英语语法", parent_id: "math" },
        ctx
      );
      assert.equal(result.allowed, false);
      assert.ok(result.reason?.includes("英语"));
      assert.ok(result.reason?.includes("数学"));
    });

    it("allows same-subject create_node (math-equation under math)", async () => {
      const ctx: GuardContext = { ...makeCtx(), selectedNodeId: "math" };
      const result = await guardCreateNode(
        { node_id: "math-equation", node_label: "方程", parent_id: "math" },
        ctx
      );
      assert.equal(result.allowed, true);
    });

    it("allows create_node under root regardless of subject", async () => {
      const ctx = makeCtx();
      const result = await guardCreateNode(
        { node_id: "english", node_label: "英语", parent_id: "root" },
        ctx
      );
      assert.equal(result.allowed, true);
    });

    it("allows create_node when parent_id is not provided (defaults to root later)", async () => {
      const ctx = makeCtx();
      const result = await guardCreateNode(
        { node_id: "chinese-poetry", node_label: "古诗" },
        ctx
      );
      assert.equal(result.allowed, true);
    });

    it("blocks cross-subject even without selected node context", async () => {
      const ctx = makeCtx();
      const result = await guardCreateNode(
        { node_id: "chinese-reading", node_label: "阅读理解", parent_id: "math" },
        ctx
      );
      assert.equal(result.allowed, false);
      assert.ok(result.reason?.includes("语文"));
    });

    it("allows create_node under a page:note parent (note-* parent, sr-* page:intro)", async () => {
      const noteId = "note-jffiibbefjadeigdbcddbahbagcbfbib";
      const ctx: GuardContext = { ...makeCtx(), selectedNodeId: noteId };
      const result = await guardCreateNode(
        {
          node_id: "sr-michelson-morley-experiment",
          node_label: "迈克耳孙—莫雷实验：假设、预测与零结果",
          parent_id: noteId,
          node_type: "page:intro",
        },
        ctx
      );
      assert.equal(result.allowed, true);
    });
  });

  describe("guardConfig node limits", () => {
    it("maxTagsPerNode is 50", () => {
      assert.equal(guardConfig.nodeLimits.maxTagsPerNode, 50);
    });
  });

  describe("guardConfig maxNodeCount", () => {
    it("is 5000", () => {
      assert.equal(guardConfig.nodeLimits.maxNodeCount, 5000);
    });
  });

  describe("guardConfig maxPageCount", () => {
    it("is 5000", () => {
      assert.equal(guardConfig.nodeLimits.maxPageCount, 5000);
    });
  });
});

// ---------------------------------------------------------------------------
// 页面绑定漂移守卫（bug: update_node 隐式新建页面导致绑定漂移）
//
// 派生规则：「{nodeId}.html 优先，否则磁盘字母序第一」⇒ 有两条改变用户所见页面的路径：
//   ① 写规范名（事故路径）  ② 写一个排序在现有主文件之前的新名字
// guard 用**全量** bindingChanges 判定，两条都拦；模型可用 switch_display_page: true 显式声明。
// ---------------------------------------------------------------------------
const BINDING_TEST_DIR = path.join(process.cwd(), "data-test-guard-binding");
const BINDING_USER = "user1";

function bindingCtx(): GuardContext {
  return {
    userId: BINDING_USER,
    traceId: "t_binding",
    sessionToolCalls: [],
    dataDir: BINDING_TEST_DIR,
  };
}

async function seedNodeDir(nodeId: string, files: string[]): Promise<void> {
  const dir = path.join(BINDING_TEST_DIR, BINDING_USER, "nodes", nodeId);
  await fse.ensureDir(dir);
  for (const f of files) {
    await fse.outputFile(path.join(dir, f), `<h1>${f}</h1>`);
  }
}

describe("Guard：页面绑定漂移（全量 bindingChanges 判定）", () => {
  beforeEach(async () => {
    await removeDirWithRetry(BINDING_TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(BINDING_TEST_DIR);
  });

  it("非规范名页面 + 未传 html_filename → 放行（默认复用当前主文件，不新增）", async () => {
    await seedNodeDir("demo-node", ["learn-decompose.html"]);
    const result = await guardUpdateNode(
      { node_id: "demo-node", html: "<h1>整章重写</h1>" },
      bindingCtx(),
    );
    assert.equal(result.allowed, true);
  });

  it("非规范名页面 + 显式写 {nodeId}.html → 拒绝（原始事故路径），理由给出可执行改法", async () => {
    await seedNodeDir("demo-node", ["learn-decompose.html"]);
    const result = await guardUpdateNode(
      { node_id: "demo-node", html: "<h1>整章重写</h1>", html_filename: "demo-node" },
      bindingCtx(),
    );
    assert.equal(result.allowed, false);
    assert.ok(result.reason?.includes("learn-decompose.html"), `理由应含现有文件名: ${result.reason}`);
    assert.ok(result.reason?.includes("demo-node.html"), `理由应含将被写入的文件名: ${result.reason}`);
    assert.ok(result.reason?.includes("html_filename"), `理由应给出改法: ${result.reason}`);
  });

  it("非规范名页面 + 显式写规范名 + switch_display_page → 放行（显式声明切换）", async () => {
    await seedNodeDir("demo-node", ["learn-decompose.html"]);
    const result = await guardUpdateNode(
      {
        node_id: "demo-node",
        html: "<h1>整章重写</h1>",
        html_filename: "demo-node",
        switch_display_page: true,
      },
      bindingCtx(),
    );
    assert.equal(result.allowed, true);
  });

  it("非规范名页面 + 显式新名排序在前 → 拒绝（字母序同样能抢绑定）", async () => {
    await seedNodeDir("demo-node", ["fraction-intro.html"]);
    const result = await guardUpdateNode(
      { node_id: "demo-node", html: "<h1>x</h1>", html_filename: "fraction-exercise" },
      bindingCtx(),
    );
    assert.equal(result.allowed, false);
    assert.ok(result.reason?.includes("fraction-exercise.html"));
  });

  it("非规范名页面 + 显式新名排序在后 → 放行（新增不显示的第二页）", async () => {
    await seedNodeDir("demo-node", ["fraction-intro.html"]);
    const result = await guardUpdateNode(
      { node_id: "demo-node", html: "<h1>x</h1>", html_filename: "zzz-extra" },
      bindingCtx(),
    );
    assert.equal(result.allowed, true);
  });

  it("规范名节点 + 显式规范名 → 放行（原地覆盖）", async () => {
    await seedNodeDir("demo-node", ["demo-node.html"]);
    const result = await guardUpdateNode(
      { node_id: "demo-node", html: "<h1>x</h1>", html_filename: "demo-node" },
      bindingCtx(),
    );
    assert.equal(result.allowed, true);
  });

  it("无页面节点 → 放行（首次建页不算改变绑定）", async () => {
    await seedNodeDir("demo-node", []);
    const result = await guardUpdateNode(
      { node_id: "demo-node", html: "<h1>x</h1>" },
      bindingCtx(),
    );
    assert.equal(result.allowed, true);
  });

  it("只改元数据（无 html）→ 放行，且不读盘", async () => {
    const result = await guardUpdateNode(
      { node_id: "not-exist-node", label: "改名" },
      bindingCtx(),
    );
    assert.equal(result.allowed, true);
  });

  it("dataDir 缺失 → fail-open 放行（不因基础设施问题拦业务）", async () => {
    const ctx: GuardContext = {
      userId: BINDING_USER,
      traceId: "t_binding",
      sessionToolCalls: [],
    };
    const result = await guardUpdateNode(
      { node_id: "demo-node", html: "<h1>x</h1>", html_filename: "demo-node" },
      ctx,
    );
    assert.equal(result.allowed, true);
  });

  it("节点目录不存在 / 读盘异常 → fail-open 放行", async () => {
    const result = await guardUpdateNode(
      { node_id: "no-such-node", html: "<h1>x</h1>", html_filename: "no-such-node" },
      bindingCtx(),
    );
    assert.equal(result.allowed, true);
  });

  it("guardForTool('update_node') 已接线：走同一条判定", async () => {
    await seedNodeDir("demo-node", ["learn-decompose.html"]);
    const blocked = await guardForTool(
      "update_node",
      { node_id: "demo-node", html: "<h1>x</h1>", html_filename: "demo-node" },
      bindingCtx(),
    );
    assert.equal(blocked.allowed, false);
  });

  it("多文件无规范名：写中间名不抢绑定 → 放行", async () => {
    await seedNodeDir("demo-node", ["a.html", "c.html"]);
    const result = await guardUpdateNode(
      { node_id: "demo-node", html: "<h1>x</h1>", html_filename: "b" },
      bindingCtx(),
    );
    assert.equal(result.allowed, true);
  });

  it("多文件无规范名：写最前名抢绑定 → 拒绝", async () => {
    await seedNodeDir("demo-node", ["b.html", "c.html"]);
    const result = await guardUpdateNode(
      { node_id: "demo-node", html: "<h1>x</h1>", html_filename: "a" },
      bindingCtx(),
    );
    assert.equal(result.allowed, false);
  });
});

describe("Guard：merge_nodes 页面意图（M-1/M-2）", () => {
  beforeEach(async () => {
    await removeDirWithRetry(BINDING_TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(BINDING_TEST_DIR);
  });

  it("源节点合计 ≥2 个页面 + 未传 keep_pages → 拒绝（要求显式表态，并指路 combine_pages）", async () => {
    await seedNodeDir("src-a", ["intro-a.html"]);
    await seedNodeDir("src-b", ["intro-b.html"]);
    const result = await guardMergeNodes(
      { node_ids: ["src-a", "src-b"], merged_node_id: "src-merged", merged_node_label: "合并" },
      bindingCtx(),
    );
    assert.equal(result.allowed, false);
    assert.ok(result.reason?.includes("keep_pages"), `理由应给出显式声明参数: ${result.reason}`);
    assert.ok(result.reason?.includes("combine_pages"), `理由应指路内容合并工具: ${result.reason}`);
  });

  it("显式 keep_pages: true（只整理结构）→ 放行", async () => {
    await seedNodeDir("src-a", ["intro-a.html"]);
    await seedNodeDir("src-b", ["intro-b.html"]);
    const result = await guardMergeNodes(
      {
        node_ids: ["src-a", "src-b"],
        merged_node_id: "src-merged",
        merged_node_label: "合并",
        keep_pages: true,
      },
      bindingCtx(),
    );
    assert.equal(result.allowed, true);
  });

  it("M3：merge_nodes 收到旧的 html 形状 → 页面意图检查不再把它当内容合并（工具层会直接拒绝）", async () => {
    await seedNodeDir("src-a", ["intro-a.html"]);
    await seedNodeDir("src-b", ["intro-b.html"]);
    const result = await guardMergeNodes(
      {
        node_ids: ["src-a", "src-b"],
        merged_node_id: "src-merged",
        merged_node_label: "合并",
        html: "<h1>整合后的一页</h1>",
      },
      bindingCtx(),
    );
    assert.equal(result.allowed, false, "html 不再等于「内容合并」，未传 keep_pages 仍应被拦");
  });

  it("combine_pages：源页 ≥2 也不需要 keep_pages（工具本身就要求 html）→ 放行", async () => {
    await seedNodeDir("src-a", ["intro-a.html"]);
    await seedNodeDir("src-b", ["intro-b.html"]);
    const result = await guardCombinePages(
      {
        node_ids: ["src-a", "src-b"],
        merged_node_id: "src-merged",
        merged_node_label: "整合页",
        html: "<h1>整合后的一页</h1>",
      },
      bindingCtx(),
    );
    assert.equal(result.allowed, true);
  });

  it("combine_pages：html 含 Unicode 数学符号 → 拒绝（与其它写 HTML 的工具同一条红线）", async () => {
    const result = await guardCombinePages(
      {
        node_ids: ["src-a", "src-b"],
        merged_node_id: "src-merged",
        merged_node_label: "整合页",
        html: "<p>面积是 3×4</p>",
      },
      bindingCtx(),
    );
    assert.equal(result.allowed, false);
  });

  it("combine_pages：少于 2 个节点 → 拒绝", async () => {
    const result = await guardCombinePages(
      { node_ids: ["src-a"], merged_node_id: "src-merged", merged_node_label: "整合页", html: "<h1>x</h1>" },
      bindingCtx(),
    );
    assert.equal(result.allowed, false);
  });

  it("源节点合计只有 1 个页面 → 放行（不会产生多页节点）", async () => {
    await seedNodeDir("src-a", ["intro-a.html"]);
    await seedNodeDir("src-b", []);
    const result = await guardMergeNodes(
      { node_ids: ["src-a", "src-b"], merged_node_id: "src-merged", merged_node_label: "合并" },
      bindingCtx(),
    );
    assert.equal(result.allowed, true);
  });

  it("源节点都没有页面 → 放行", async () => {
    await seedNodeDir("src-a", []);
    await seedNodeDir("src-b", []);
    const result = await guardMergeNodes(
      { node_ids: ["src-a", "src-b"], merged_node_id: "src-merged", merged_node_label: "合并" },
      bindingCtx(),
    );
    assert.equal(result.allowed, true);
  });

  it("dataDir 缺失 → fail-open 放行", async () => {
    const ctx: GuardContext = { userId: BINDING_USER, traceId: "t_binding", sessionToolCalls: [] };
    const result = await guardMergeNodes(
      { node_ids: ["src-a", "src-b"], merged_node_id: "src-merged", merged_node_label: "合并" },
      ctx,
    );
    assert.equal(result.allowed, true);
  });
});
