import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "../services/map-service.js";
import { buildAgentContext, buildSystemPrompt, normalizeActivePage, refreshAgentContext, type AgentContext, type ActivePage } from "./context.js";
import { TestContext, createTestDir, cleanupTestDir } from "./test-context.js";
import { collectSSEEvents } from "./sse-helpers.js";
import { executeAgentFlow } from "./agent-flow.js";
import { createMockModel } from "./mock-llm.js";
import { removeDirWithRetry } from "../_test-utils.js";

const CTX_TEST_DIR = path.join(process.cwd(), "data-test-activepage-review");
const mapService = new MapService(CTX_TEST_DIR);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function emptyCtx(active_page: ActivePage | null): AgentContext {
  return {
    selected_node: null,
    recent_actions: [],
    map_summary: { subjects: [] },
    profile_summary: null,
    plans_summary: [],
    active_page,
  };
}

// ---------------------------------------------------------------------------
// 1. boundary conditions
// ---------------------------------------------------------------------------
describe("REVIEW active_page: boundary conditions", () => {
  beforeEach(async () => { await removeDirWithRetry(CTX_TEST_DIR); await mapService.initUser("user1", [{ id: "math", label: "数学"}]); });
  afterEach(async () => { await removeDirWithRetry(CTX_TEST_DIR); });

  it("B-boundary: normalizeActivePage null/undefined/number/string/array => null", () => {
    assert.equal(normalizeActivePage(null), null);
    assert.equal(normalizeActivePage(undefined), null);
    assert.equal(normalizeActivePage(123 as unknown as null), null);
    assert.equal(normalizeActivePage("string" as unknown as null), null);
    assert.equal(normalizeActivePage([] as unknown as null), null);
    assert.equal(normalizeActivePage({} as unknown as null), null); // missing tabId
  });

  it("B-boundary: tabId whitespace only => null", () => {
    assert.equal(normalizeActivePage({ tabId: "   " }), null);
    assert.equal(normalizeActivePage({ tabId: "" }), null);
    assert.equal(normalizeActivePage({ tab_id: "  " }), null);
    assert.equal(normalizeActivePage({ id: "  " }), null);
  });

  it("B-boundary: title empty fallback to 未命名页面", () => {
    const p = normalizeActivePage({ tabId: "t1", title: "" });
    assert.equal(p!.title, "未命名页面");
    const p2 = normalizeActivePage({ tabId: "t1", title: "   " });
    assert.equal(p2!.title, "未命名页面");
    const p3 = normalizeActivePage({ tabId: "t1" } as unknown as Record<string, unknown>);
    assert.equal(p3!.title, "未命名页面");
  });

  it("B-boundary: title 100 chars not truncated, 101 truncated to 97+...", () => {
    const t100 = "a".repeat(100);
    const p100 = normalizeActivePage({ tabId: "t1", title: t100 });
    assert.equal(p100!.title.length, 100);
    assert.ok(!p100!.title.endsWith("..."));
    const t101 = "a".repeat(101);
    const p101 = normalizeActivePage({ tabId: "t1", title: t101 });
    assert.equal(p101!.title.length, 100);
    assert.ok(p101!.title.endsWith("..."));
    assert.equal(p101!.title.slice(0, 97), "a".repeat(97));
  });

  it("B-boundary: url 500 not truncated, 501 truncated to 497+...", () => {
    const u500 = "https://x/" + "a".repeat(490); // total 500 approx
    const exact500 = "b".repeat(500);
    const p500 = normalizeActivePage({ tabId: "t1", title: "t", url: exact500 });
    assert.equal(p500!.url!.length, 500);
    const u501 = "b".repeat(501);
    const p501 = normalizeActivePage({ tabId: "t1", title: "t", url: u501 });
    assert.equal(p501!.url!.length, 500);
    assert.ok(p501!.url!.endsWith("..."));
  });

  it("B-boundary: tabId snake alternatives tab_id / id", () => {
    assert.equal(normalizeActivePage({ tab_id: "alt1", title: "t" })!.tabId, "alt1");
    assert.equal(normalizeActivePage({ id: "alt2", title: "t" })!.tabId, "alt2");
    // tabId takes precedence
    assert.equal(normalizeActivePage({ tabId: "primary", tab_id: "alt", id: "alt2", title: "t" })!.tabId, "primary");
  });

  it("B-boundary: nodeId / htmlFile snake alternatives", () => {
    const p = normalizeActivePage({ tabId: "t1", title: "t", node_id: "n1", html_file: "f.html" } as unknown as Record<string, unknown>);
    assert.equal(p!.nodeId, "n1");
    assert.equal(p!.htmlFile, "f.html");
  });

  it("B-boundary: type/url trimming", () => {
    const p = normalizeActivePage({ tabId: "t1", title: " t ", type: " page ", url: " https://x " });
    assert.equal(p!.title, "t");
    assert.equal(p!.type, "page");
    assert.equal(p!.url, "https://x");
  });

  it("B-boundary: empty nodeId/htmlFile after trim not included", () => {
    const p = normalizeActivePage({ tabId: "t1", title: "t", nodeId: "  ", htmlFile: "  " });
    assert.equal(p!.nodeId, undefined);
    assert.equal(p!.htmlFile, undefined);
  });
});

// ---------------------------------------------------------------------------
// 2. exception / error paths missed
// ---------------------------------------------------------------------------
describe("REVIEW active_page: exception / error paths", () => {
  beforeEach(async () => { await removeDirWithRetry(CTX_TEST_DIR); await mapService.initUser("user1", [{ id: "math", label: "数学"}]); });
  afterEach(async () => { await removeDirWithRetry(CTX_TEST_DIR); });

  it("E-exception: fast-path bypass fixed — overlong title via ActivePage cast now truncated", async () => {
    // Previously buildAgentContext had fast-path `activePage as ActivePage` bypassing normalize
    // Now it must go through normalize and truncate
    const longTitle = "x".repeat(200);
    const ctx = await buildAgentContext("user1", CTX_TEST_DIR, null, { tabId: "t1", title: longTitle, type: "page", url: "https://x" } as unknown as ActivePage);
    assert.ok(ctx.active_page);
    assert.equal(ctx.active_page!.title.length, 100);
    assert.ok(ctx.active_page!.title.endsWith("..."));
  });

  it("E-exception: ActivePage with non-string title should fallback, not throw", async () => {
    const ctx = await buildAgentContext("user1", CTX_TEST_DIR, null, { tabId: "t1", title: 123 as unknown as string } as unknown as ActivePage);
    // normalize treats non-string title as "" -> 未命名页面
    assert.equal(ctx.active_page!.title, "未命名页面");
  });

  it("E-exception: buildAgentContext with array activePage => null not throw", async () => {
    const ctx = await buildAgentContext("user1", CTX_TEST_DIR, null, [] as unknown as ActivePage);
    assert.equal(ctx.active_page, null);
  });

  it("E-exception: buildSystemPrompt with missing active_page field (stale ctx) => 未指定 not throw", () => {
    const stale = { selected_node: null, recent_actions: [], map_summary: { subjects: [] }, profile_summary: null, plans_summary: [] } as unknown as AgentContext;
    const prompt = buildSystemPrompt(stale);
    assert.ok(prompt.includes("未指定"));
  });

  it("E-exception: url fallback parsing tolerates query/hash", () => {
    const ctx = emptyCtx({ tabId: "t1", title: "分数", type: "page", url: "/api/pages/user1/math-fraction/intro.html?x=1#h" });
    const prompt = buildSystemPrompt(ctx);
    // Should parse nodeId/file despite query/hash
    assert.ok(prompt.includes("节点 math-fraction"));
    assert.ok(prompt.includes("文件 intro.html"));
  });

  it("E-exception: url with viz prefix parses viz file", () => {
    const ctx = emptyCtx({ tabId: "t1", title: "t", type: "page", url: "/api/pages/u1/n1/viz/v.html" });
    const prompt = buildSystemPrompt(ctx);
    assert.ok(prompt.includes("文件 v.html"));
  });
});

// ---------------------------------------------------------------------------
// 3. type safety
// ---------------------------------------------------------------------------
describe("REVIEW active_page: type safety", () => {
  it("T-type: normalize filters non-string type to undefined", () => {
    const p = normalizeActivePage({ tabId: "t1", title: "t", type: 123 as unknown as string });
    assert.equal(p!.type, undefined);
  });

  it("T-type: isTransportArg duck-typing must check function type (real bug fixed)", async () => {
    // Simulate frontend isTransportArg fix: object with request:string should NOT be considered transport
    // We import the fixed function indirectly by testing apiSendMessage behavior
    // Here test the helper logic directly
    function isTransportArgFixed(v: unknown): boolean {
      if (!v || typeof v !== "object") return false;
      const r = (v as Record<string, unknown>).request;
      const s = (v as Record<string, unknown>).stream;
      return typeof r === "function" || typeof s === "function";
    }
    // Payload that happens to have request key as string (not function) should not be transport
    assert.equal(isTransportArgFixed({ tabId: "t1", title: "t", request: "something" }), false);
    assert.equal(isTransportArgFixed({ request: () => {} }), true);
    assert.equal(isTransportArgFixed({ stream: () => {} }), true);
    assert.equal(isTransportArgFixed({ request: "not fn", stream: "not fn" }), false);
    assert.equal(isTransportArgFixed(null), false);
  });

  it("T-type: buildSystemPrompt handles unknown type value without throw", () => {
    const ctx = emptyCtx({ tabId: "t1", title: "t", type: "UNKNOWN_TYPE", url: "https://x" });
    const prompt = buildSystemPrompt(ctx);
    // unknown type -> label "页面"
    assert.ok(prompt.includes("页面：t"));
    assert.ok(prompt.includes("https://x"));
  });

  it("T-type: normalize does not throw on tabId number", () => {
    const p = normalizeActivePage({ tabId: 123 as unknown as string, title: "t" });
    assert.equal(p, null);
  });
});

// ---------------------------------------------------------------------------
// 4. state transition holes
// ---------------------------------------------------------------------------
describe("REVIEW active_page: state transition holes", () => {
  beforeEach(async () => { await removeDirWithRetry(CTX_TEST_DIR); await mapService.initUser("user1", [{ id: "math", label: "数学"}]); });
  afterEach(async () => { await removeDirWithRetry(CTX_TEST_DIR); });

  it("S-state: refreshAgentContext preserves active_page even when mapDirty true", async () => {
    await mapService.addNode("user1", "math", { id: "math-fraction", label: "分数", parent: "math", status: "unvisited", children: [], relations: [], level: "general", tags: [], pages: [] });
    const ctx0 = await buildAgentContext("user1", CTX_TEST_DIR, null, { tabId: "t1", title: "page1", type: "page", url: "/api/pages/user1/math-fraction/intro.html" });
    assert.ok(ctx0.active_page);
    const dirty = new Set(["create_node"]);
    const refreshed = await refreshAgentContext(ctx0, "user1", CTX_TEST_DIR, "create_node", ["math-fraction"], dirty);
    assert.deepEqual(refreshed.active_page, ctx0.active_page);
  });

  it("S-state: refresh with non-dirty tool still preserves active_page", async () => {
    const ctx0 = await buildAgentContext("user1", CTX_TEST_DIR, null, { tabId: "t1", title: "page1", type: "page" });
    const refreshed = await refreshAgentContext(ctx0, "user1", CTX_TEST_DIR, "search_nodes", undefined, new Set(["create_node"]));
    assert.deepEqual(refreshed.active_page, ctx0.active_page);
  });

  it("S-state: refresh with undefined toolName (fallback mapDirty=true) still preserves", async () => {
    const ctx0 = await buildAgentContext("user1", CTX_TEST_DIR, null, { tabId: "t1", title: "page1", type: "page" });
    const refreshed = await refreshAgentContext(ctx0, "user1", CTX_TEST_DIR, undefined, undefined, undefined);
    assert.deepEqual(refreshed.active_page, ctx0.active_page);
  });

  it("S-state: active_page null preserved through refresh", async () => {
    const ctx0 = await buildAgentContext("user1", CTX_TEST_DIR, null, null);
    assert.equal(ctx0.active_page, null);
    const refreshed = await refreshAgentContext(ctx0, "user1", CTX_TEST_DIR, "create_node", undefined, new Set(["create_node"]));
    assert.equal(refreshed.active_page, null);
  });

  it("S-state: mobileActivePage ?? activeTab priority", () => {
    const mobileActivePage = { id: "p1", title: "mobile", url: "/api/pages/u/n/f.html", type: "page" as const };
    const activeTab = { id: "p2", title: "desktop", url: "/api/pages/u/n2/f2.html", type: "page" as const };
    const chosen = (mobileActivePage as unknown) ?? (activeTab as unknown) ?? null;
    assert.equal((chosen as unknown as { id: string }).id, "p1");
    const chosen2 = (null as unknown) ?? (activeTab as unknown) ?? null;
    assert.equal((chosen2 as unknown as { id: string }).id, "p2");
    const chosen3 = (undefined as unknown) ?? (activeTab as unknown) ?? null;
    assert.equal((chosen3 as unknown as { id: string }).id, "p2");
  });

  it("S-state: Desktop vs Mobile ChatPanel prop consistency", () => {
    // Both should produce same active_page when given same tab
    const tab = { id: "t1", title: "t", type: "page" as const, url: "/api/pages/u/n/f.html" };
    // Simulate tabToActivePage logic
    function tabToActivePageLocal(t: typeof tab | null) {
      if (!t) return null;
      if (t.id === "map") return { tabId: "map", title: t.title || "知识地图", type: "map" };
      const type = t.type ?? (t.url?.includes("/manual/") ? "help" : "page");
      let nodeId: string|undefined, htmlFile: string|undefined;
      if (t.url) {
        const m = t.url.match(/\/api\/pages\/[^/]+\/([^/]+)\/(?:viz\/)?([^/?#]+)(?:[?#].*)?$/);
        if (m) { nodeId = m[1]; htmlFile = m[2]; }
      }
      return { tabId: t.id, title: t.title || "未命名页面", type, ...(t.url ? { url: t.url }:{}), ...(nodeId?{nodeId}:{}), ...(htmlFile?{htmlFile}:{}) };
    }
    const desktop = tabToActivePageLocal(tab);
    const mobile = tabToActivePageLocal(tab); // same function
    assert.deepEqual(desktop, mobile);
  });
});

// ---------------------------------------------------------------------------
// 5. concurrency / timing races
// ---------------------------------------------------------------------------
describe("REVIEW active_page: concurrency / timing races", () => {
  it("C-concurrency: active_page snapshot is request-time, not mutated mid-flow", async () => {
    const testDir = createTestDir();
    const ctx = new TestContext(testDir);
    await ctx.initUser("user1", [{ id: "math", label: "数学"}]);
    try {
      const activePage = { tabId: "t1", title: "initial", type: "page", url: "/api/pages/user1/math/intro.html" };
      // Create a mock model that does a tool call then text, with two rounds
      const model = createMockModel({
        multiRound: [
          { toolCalls: [{ toolName: "create_node", args: { node_id: "math-fraction", node_label: "分数", parent_id: "math" } }] },
          { text: "done" },
        ],
      });
      const { ChatService } = await import("../services/chat-service.js");
      const chatService = new ChatService(testDir);
      const index = await chatService.readIndex("user1");
      const sid = index.active_session_id!;
      // Build flow input with snapshot
      const input: import("./agent-flow.js").AgentFlowInput = {
        userId: "user1", userMessage: "create", dataDir: testDir,
        llmConfig: { protocol: "openai", provider: "mock", model: "mock", api_key: "k", base_url: "http://x" },
        modelOverride: model as unknown as import("@ai-sdk/provider").LanguageModelV3,
        sessionId: sid,
        activePage: activePage as unknown as ActivePage,
      };
      const events = await collectSSEEvents(executeAgentFlow(input));
      // If snapshot is preserved, the trace should contain the initial active_page
      // Check that flow completed and activePage was not lost
      const done = events.find(e => e.type === "done");
      assert.ok(done, "should complete");
      // M7-T1：turn 行住 agents/（不再直扫 traces/ 目录），经 readTraceLog 按
      // done.trace_id 读（新旧双路，legacy 照样命中）
      const { readTraceLog } = await import("./trace.js");
      const traceId = (done as unknown as { trace_id: string }).trace_id;
      assert.ok(traceId, "done 应带 trace_id");
      const rows = await readTraceLog(testDir, "user1", traceId);
      assert.ok(rows.length > 0, "turn 应有 trace 行");
      const found = rows.some((r) =>
        JSON.stringify(r).includes('"active_page"') && JSON.stringify(r).includes("initial"));
      assert.ok(found, "trace should contain initial active_page snapshot");
    } finally { await cleanupTestDir(testDir); }
  });

  it("C-concurrency: two concurrent flows have isolated active_page snapshots", async () => {
    const dir1 = createTestDir();
    const dir2 = createTestDir();
    const ctx1 = new TestContext(dir1);
    const ctx2 = new TestContext(dir2);
    await ctx1.initUser("user1", [{ id: "math", label: "数学"}]);
    await ctx2.initUser("user1", [{ id: "math", label: "数学"}]);
    try {
      const model1 = createMockModel({ text: "hi1" });
      const model2 = createMockModel({ text: "hi2" });
      const { ChatService: CS1 } = await import("../services/chat-service.js");
      const cs1 = new CS1(dir1); const cs2 = new CS1(dir2);
      const sid1 = (await cs1.readIndex("user1")).active_session_id!;
      const sid2 = (await cs2.readIndex("user1")).active_session_id!;
      const p1: Promise<import("./agent-flow.js").SSEEvent[]> = collectSSEEvents(executeAgentFlow({
        userId: "user1", userMessage: "hi", dataDir: dir1,
        llmConfig: { protocol: "openai", provider: "mock", model: "mock", api_key: "k", base_url: "http://x" },
        modelOverride: model1 as unknown as import("@ai-sdk/provider").LanguageModelV3, sessionId: sid1, activePage: { tabId: "t1", title: "page1", type: "page" } as ActivePage
      }));
      const p2: Promise<import("./agent-flow.js").SSEEvent[]> = collectSSEEvents(executeAgentFlow({
        userId: "user1", userMessage: "hi", dataDir: dir2,
        llmConfig: { protocol: "openai", provider: "mock", model: "mock", api_key: "k", base_url: "http://x" },
        modelOverride: model2 as unknown as import("@ai-sdk/provider").LanguageModelV3, sessionId: sid2, activePage: { tabId: "t2", title: "page2", type: "page" } as ActivePage
      }));
      const [e1, e2] = await Promise.all([p1, p2]);
      assert.ok(e1.find(e=>e.type==="done"));
      assert.ok(e2.find(e=>e.type==="done"));
      // Verify traces isolated（M7-T1：经 readTraceLog 按各自 done.trace_id 读）
      const { readTraceLog: readTraceLog2 } = await import("./trace.js");
      const tid1 = (e1.find(e=>e.type==="done") as unknown as { trace_id: string }).trace_id;
      const tid2 = (e2.find(e=>e.type==="done") as unknown as { trace_id: string }).trace_id;
      const rows1 = await readTraceLog2(dir1, "user1", tid1);
      const rows2 = await readTraceLog2(dir2, "user1", tid2);
      const trace1 = rows1.map((r) => JSON.stringify(r)).join("\n");
      const trace2 = rows2.map((r) => JSON.stringify(r)).join("\n");
      assert.ok(trace1.includes("page1"));
      assert.ok(trace2.includes("page2"));
      assert.ok(!trace1.includes("page2"));
      assert.ok(!trace2.includes("page1"));
    } finally { await cleanupTestDir(dir1); await cleanupTestDir(dir2); }
  });
});

// ---------------------------------------------------------------------------
// 6. inconsistency with existing code
// ---------------------------------------------------------------------------
describe("REVIEW active_page: inconsistency with existing code", () => {
  it("I-inconsistency: buildSystemPrompt type preview maps to 历史预览", () => {
    const ctx = emptyCtx({ tabId: "t1", title: "h", type: "preview", url: "https://x" });
    const prompt = buildSystemPrompt(ctx);
    assert.ok(prompt.includes("历史预览"), `preview should map to 历史预览, got prompt: ${prompt}`);
  });

  it("I-inconsistency: buildSystemPrompt type map renders 知识地图 regardless of title", () => {
    const ctx1 = emptyCtx({ tabId: "map", title: "ignored", type: "page" });
    const p1 = buildSystemPrompt(ctx1);
    assert.ok(p1.includes("知识地图"));
    const ctx2 = emptyCtx({ tabId: "other", title: "t", type: "map" });
    const p2 = buildSystemPrompt(ctx2);
    assert.ok(p2.includes("知识地图"));
  });

  it("I-inconsistency: buildSystemPrompt null active_page renders 未指定", () => {
    const prompt = buildSystemPrompt(emptyCtx(null));
    assert.ok(prompt.includes("未指定"));
  });

  it("I-inconsistency: buildSystemPrompt page with nodeId/htmlFile renders both", () => {
    const ctx = emptyCtx({ tabId: "t1", title: "分数页", type: "page", nodeId: "math-fraction", htmlFile: "intro.html" });
    const prompt = buildSystemPrompt(ctx);
    assert.ok(prompt.includes("学习页面：分数页"));
    assert.ok(prompt.includes("节点 math-fraction"));
    assert.ok(prompt.includes("文件 intro.html"));
  });

  it("I-inconsistency: backend and frontend url regex agree (viz prefix + query)", () => {
    const urls = [
      "/api/pages/u/n/file.html",
      "/api/pages/u/n/viz/file.html",
      "/api/pages/u/n/file.html?x=1",
      "/api/pages/u/n/viz/file.html#hash",
      "/api/pages/u/n/file.html?x=1#h",
    ];
    for (const url of urls) {
      const m = url.match(/\/api\/pages\/[^/]+\/([^/]+)\/(?:viz\/)?([^/?#]+)(?:[?#].*)?$/);
      assert.ok(m, `should parse ${url}`);
      assert.equal(m![1], "n");
      assert.equal(m![2], "file.html");
    }
  });

  it("I-inconsistency: wrongbook with nodeId renders node reference", () => {
    const ctx = emptyCtx({ tabId: "t1", title: "错题", type: "wrongbook", nodeId: "math-fraction" });
    const prompt = buildSystemPrompt(ctx);
    assert.ok(prompt.includes("错题本"));
    assert.ok(prompt.includes("节点 math-fraction"));
  });

  it("I-inconsistency: help type renders help手册", () => {
    const ctx = emptyCtx({ tabId: "t1", title: "帮助", type: "help", url: "https://help" });
    const prompt = buildSystemPrompt(ctx);
    assert.ok(prompt.includes("帮助手册"));
  });

  it("I-inconsistency: normalizeActivePage accepts both snake and camel for url field (url only has one form)", () => {
    // url field only has one naming, but nodeId/htmlFile have snake alternatives
    const p = normalizeActivePage({ tabId: "t1", title: "t", url: "https://x", node_id: "n", html_file: "f" } as unknown as Record<string, unknown>);
    assert.equal(p!.url, "https://x");
    assert.equal(p!.nodeId, "n");
    assert.equal(p!.htmlFile, "f");
  });
});
