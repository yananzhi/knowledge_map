import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  buildPageLinkAppendix,
  contentHasPageLink,
  pageLinkPath,
  sanitizeLinkLabel,
} from "./page-link-appendix.js";
import { TestContext, createTestDir, cleanupTestDir } from "./test-context.js";

const CARD = {
  display: "已创建「分数」",
  link: "/api/pages/user1/math-fraction/math-fraction.html",
  status: "success" as const,
};

describe("buildPageLinkAppendix (B1)", () => {
  it("无卡片 / 无 link → 返回空串（不污染文本）", () => {
    assert.equal(buildPageLinkAppendix("好了", []), "");
    assert.equal(
      buildPageLinkAppendix("好了", [{ display: "读节点", status: "success" }]),
      "",
    );
  });

  it("成功卡片 + 正文无链 → 追加一行 markdown 链接", () => {
    const out = buildPageLinkAppendix("页面已创建好", [CARD]);
    assert.ok(out.includes("- [已创建「分数」](/api/pages/user1/math-fraction/math-fraction.html)"));
    assert.ok(out.includes("本次更新的学习页面"));
  });

  it("正文已含相对链接 → 不重复追加", () => {
    const content = `看这里 [分数]( /api/pages/user1/math-fraction/math-fraction.html )`;
    assert.equal(buildPageLinkAppendix(content, [CARD]), "");
  });

  it("正文含绝对 URL（模型复制款）→ 按 pathname 去重，不追加", () => {
    const content = "打开 https://example.com/api/pages/user1/math-fraction/math-fraction.html 看看";
    assert.equal(buildPageLinkAppendix(content, [CARD]), "");
  });

  it("失败/拒绝的卡片不追加", () => {
    assert.equal(buildPageLinkAppendix("好了", [{ ...CARD, status: "error" }]), "");
    assert.equal(buildPageLinkAppendix("好了", [{ ...CARD, status: "rejected" }]), "");
  });

  it("非页面 link（无 /api/pages/ 前缀）不追加", () => {
    assert.equal(
      buildPageLinkAppendix("好了", [{ display: "x", link: "/api/history/u/f", status: "success" }]),
      "",
    );
  });

  it("viz 内页不追加（功能已废弃，双保险）", () => {
    assert.equal(
      buildPageLinkAppendix("好了", [{
        display: "动画",
        link: "/api/pages/user1/math-fraction/viz/demo.html",
        status: "success",
      }]),
      "",
    );
  });

  it("多页面逐行列出；同一页面去重（query 差异视为同一页）", () => {
    const out = buildPageLinkAppendix("做了两页", [
      CARD,
      { display: "HTML 已修改", link: "/api/pages/user1/chinese-poem/chinese-poem.html", status: "success" },
      { ...CARD, link: "/api/pages/user1/math-fraction/math-fraction.html?x=1" },
    ]);
    const lines = out.split("\n").filter((l) => l.startsWith("- ["));
    assert.equal(lines.length, 2);
    assert.ok(out.includes("chinese-poem.html)"));
  });

  it("display 缺失/空白 → 默认 label；方括号被转义", () => {
    assert.ok(buildPageLinkAppendix("x", [{ link: CARD.link, status: "success" }]).includes("[查看页面]("));
    assert.ok(
      buildPageLinkAppendix("x", [{ display: "a]b[c", link: CARD.link, status: "success" }]).includes("[a］b［c]("),
    );
  });
});

describe("B1 端到端（mock turn：runAgentFlow）", () => {
  let ctx: TestContext;
  let testDir: string;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  async function lastAssistant() {
    const index = await ctx.chatService.readIndex("user1");
    const session = await ctx.chatService.readSession("user1", index.active_session_id!);
    assert.ok(session, "session should exist");
    const assistant = [...session.messages].reverse().find((m) => m.role === "assistant");
    assert.ok(assistant, "should have an assistant message");
    return assistant;
  }

  function createPageRound(finalText: string) {
    return {
      multiRound: [
        {
          toolCalls: [{
            toolName: "create_node",
            args: {
              node_id: "math-fraction",
              node_label: "分数",
              parent_id: "math",
              html: "<h1>分数</h1>",
              html_filename: "math-fraction.html",
            },
          }],
        },
        { text: finalText },
      ],
    };
  }

  it("正文无链 → 持久化文本 + SSE text 事件都补上链接", async () => {
    const events = await ctx.runAgentFlow("user1", "创建分数页面", createPageRound("页面已创建好"), "math");

    const assistant = await lastAssistant();
    assert.ok(
      assistant.content.includes("/api/pages/user1/math-fraction/math-fraction.html"),
      `持久化文本应含页面链接，实际: ${assistant.content.slice(-200)}`,
    );
    const textEvents = events.filter((e) => e.type === "text") as Array<{ content?: string }>;
    assert.ok(
      textEvents.some((e) => e.content?.includes("/api/pages/user1/math-fraction/math-fraction.html")),
      "补发的 text 事件应含链接（live 前端同步看到）",
    );
  });

  it("正文已有链接 → 不重复追加", async () => {
    await ctx.runAgentFlow(
      "user1",
      "创建分数页面",
      createPageRound("看这里 [分数](/api/pages/user1/math-fraction/math-fraction.html)"),
      "math",
    );

    const assistant = await lastAssistant();
    assert.ok(!assistant.content.includes("本次更新的学习页面"), "已有链接时不应追加段落");
  });

  it("纯文本轮（无工具）→ 文本原样，不追加", async () => {
    await ctx.runAgentFlow("user1", "你好", { text: "你好呀！" });
    const assistant = await lastAssistant();
    assert.equal(assistant.content, "你好呀！");
  });
});
describe("pageLinkPath / contentHasPageLink / sanitizeLinkLabel", () => {
  it("pageLinkPath 去 query/hash", () => {
    assert.equal(pageLinkPath("/api/pages/u/n/f.html?x=1#h"), "/api/pages/u/n/f.html");
  });

  it("contentHasPageLink 空路径不误判", () => {
    assert.equal(contentHasPageLink("anything", ""), false);
  });

  it("sanitizeLinkLabel 截断 40 字符并去首尾空白", () => {
    const long = `  ${"x".repeat(100)}  `;
    assert.equal(sanitizeLinkLabel(long).length, 40);
  });
});
