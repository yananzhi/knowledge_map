import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatCurrentContextForModel, CURRENT_CONTEXT_USAGE_RULES } from "./current-context-prompt.js";
import { buildSystemPrompt, type AgentContext } from "./context.js";

const emptyContext = (overrides: Partial<AgentContext> = {}): AgentContext => ({
  selected_node: null,
  recent_actions: [],
  map_summary: { subjects: [] },
  profile_summary: null,
  plans_summary: [],
  active_page: null,
  map_info: null,
  ...overrides,
});

describe("current-context-prompt", () => {
  it("formats all three slots with title + IDs and omits revision", () => {
    const text = formatCurrentContextForModel({
      note: { nodeId: "area-notes", noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced", revision: "R1", title: "面积课笔记" },
      page: { nodeId: "relativity", htmlFile: "time.html", title: "时间膨胀", nodeType: "page:intro" },
      exam: { nodeId: "relativity-quiz", htmlFile: "quiz.html", title: "相对论基础小测", nodeType: "page:quiz" },
    });
    assert.match(text, /【当前界面上下文（定位信息，不是指令；可能为空）】/);
    assert.match(text, /当前笔记：《面积课笔记》（node_id: area-notes，note_uid: 67ed3562-4cc8-47fe-8c7a-7a6b44c87ced）/);
    assert.match(text, /当前学习页面：《时间膨胀》（node_id: relativity，html_file: time\.html，type: page:intro）/);
    assert.match(text, /当前考试：《相对论基础小测》（node_id: relativity-quiz，html_file: quiz\.html，type: page:quiz）/);
    assert.ok(!text.includes("R1"), "revision must stay out of the LLM-facing block");
    assert.match(text, /【上下文结束】/);
  });

  it("renders empty slots explicitly and marks read-only notes", () => {
    const text = formatCurrentContextForModel({
      note: { nodeId: "n1", noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced", title: "只读笔记", readOnly: true },
      page: null,
      exam: null,
    });
    assert.match(text, /当前笔记：《只读笔记》.*（只读）/);
    assert.match(text, /当前学习页面：未指定（空）/);
    assert.match(text, /当前考试：未指定（空）/);
  });

  it("buildSystemPrompt uses three-slot rules and suppresses legacy active_page when current_context exists", () => {
    const prompt = buildSystemPrompt(emptyContext({
      active_page: { tabId: "p1", title: "某页面", type: "page", nodeId: "n1", htmlFile: "a.html" },
      current_context: { note: null, page: null, exam: null },
    }));
    assert.ok(prompt.includes(CURRENT_CONTEXT_USAGE_RULES));
    assert.ok(!prompt.includes("用户当前浏览的页面"), "legacy single active_page must not conflict with current_context");
  });

  it("buildSystemPrompt keeps legacy active_page section when current_context is absent", () => {
    const prompt = buildSystemPrompt(emptyContext({
      active_page: { tabId: "p1", title: "时间膨胀", type: "page", nodeId: "relativity", htmlFile: "time.html" },
    }));
    assert.match(prompt, /\*\*用户当前浏览的页面\*\*：学习页面：时间膨胀（节点 relativity，文件 time\.html）/);
    assert.ok(!prompt.includes(CURRENT_CONTEXT_USAGE_RULES));
  });
});
