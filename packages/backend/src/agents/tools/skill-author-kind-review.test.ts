/**
 * skill-author-kind-review.test.ts — S16：author 工具 kind 分流 + 落盘前审核门 + 定义 T2 话术。
 *
 * 覆盖：list 输出 kind/enabled；save kind 参数（默认按需；系统写 load 行、无 description 行，
 * 走服务层 kind 校验）；review_ack 门（mock 审核模型：有发现拦、无 ack 放行、ack 放行+注记、
 * 无模型静默跳过）；skill-author 定义含 kind 一问/系统过宽/review 落盘句/执行轮真相。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "../mock-llm.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import {
  makeSkillAuthoringTools,
  LIST_SKILLS_TOOL_NAME,
  SAVE_USER_SKILL_TOOL_NAME,
} from "./skill-authoring-tools.js";
import { SkillsService } from "../../services/skills-service.js";
import { readAgentFile } from "../trace.js";
import { SKILL_AUTHOR_SKILL } from "../skills/skill-author/definition.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { ToolContext } from "./context.js";
import type { AgentToolDef, ToolResult } from "./types.js";

const TEST_DIR = path.join(process.cwd(), `data-test-author-kind-${process.pid}-${Date.now()}`);

let userSeq = 0;
function newUser(): string {
  userSeq += 1;
  return `ku${userSeq}`;
}

function makeTools(userId: string, reviewModel?: LanguageModelV3): Record<string, AgentToolDef> {
  return makeSkillAuthoringTools({
    userId,
    dataDir: TEST_DIR,
    skillsService: new SkillsService(TEST_DIR),
    ...(reviewModel ? { skillReviewModelOverride: reviewModel } : {}),
  } as unknown as ToolContext);
}

async function call(
  tools: Record<string, AgentToolDef>,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const def = tools[name];
  assert.ok(def, `工具 ${name} 应存在`);
  return def.execute(args);
}

const REVIEW_CLEAN = JSON.stringify({ conflicts: [], ambiguities: [], unexecutable: [], surfaces: ["chat"] });
const REVIEW_DIRTY = JSON.stringify({
  conflicts: [{ a: "草稿", b: "batch", topic: "批量", why: "撞车", suggestion: "缩窄" }],
  ambiguities: [],
  unexecutable: [],
  surfaces: ["batch"],
});

function reviewMock(text: string): LanguageModelV3 {
  return createMockModel({ text }) as unknown as LanguageModelV3;
}

describe("S16 author list kind/enabled", () => {
  before(async () => { await removeDirWithRetry(TEST_DIR); });
  after(async () => { await removeDirWithRetry(TEST_DIR); });

  it("list 输出每项带 kind + enabled（与 UI 开关口径同源）", async () => {
    const user = newUser();
    const tools = makeTools(user);
    const result = await call(tools, LIST_SKILLS_TOOL_NAME, {});
    assert.equal(result.result, "success");
    const skills = (result.data as { skills: Array<Record<string, unknown>> }).skills;
    assert.ok(skills.length > 0);
    for (const s of skills) {
      assert.ok(s.kind === "system" || s.kind === "on-demand", `${String(s.skill_id)} 应有 kind`);
      assert.equal(typeof s.enabled, "boolean", `${String(s.skill_id)} 应有 enabled`);
    }
    const batch = skills.find((s) => s.skill_id === "batch");
    assert.equal(batch?.kind, "on-demand");
    assert.equal(batch?.enabled, true);
  });
});

describe("S16 author save kind 分流", () => {
  before(async () => { await removeDirWithRetry(TEST_DIR); });
  after(async () => { await removeDirWithRetry(TEST_DIR); });

  it("默认按需：不传 kind 落盘 on-demand（老调用零迁移）", async () => {
    const user = newUser();
    const tools = makeTools(user);
    await call(tools, LIST_SKILLS_TOOL_NAME, {});
    const result = await call(tools, SAVE_USER_SKILL_TOOL_NAME, {
      title: "Kousuan Drill",
      description: "练口算时用。",
      instructions: "出 10 道口算题。",
    });
    assert.equal(result.result, "success", String(result.display));
    const raw = await fse.readFile(
      path.join(TEST_DIR, user, "skills", String((result.data as { skill_id: string }).skill_id), "SKILL.md"),
      "utf8",
    );
    assert.ok(raw.includes("load: on-demand"));
    assert.ok(raw.includes("description:"));
  });

  it("kind=system：写 load 行、无 description 行（与前端同形）", async () => {
    const user = newUser();
    const tools = makeTools(user);
    await call(tools, LIST_SKILLS_TOOL_NAME, {});
    const result = await call(tools, SAVE_USER_SKILL_TOOL_NAME, {
      title: "Always Zh",
      instructions: "永远用中文。",
      kind: "system",
    });
    assert.equal(result.result, "success", String(result.display));
    const raw = await fse.readFile(
      path.join(TEST_DIR, user, "skills", String((result.data as { skill_id: string }).skill_id), "SKILL.md"),
      "utf8",
    );
    assert.ok(raw.includes("load: system"));
    assert.ok(!raw.includes("description:"), "系统行应省略 description");
  });

  it("kind 分流校验走服务层：系统超 1000 字被拒（工具不另起校验）", async () => {
    const user = newUser();
    const tools = makeTools(user);
    await call(tools, LIST_SKILLS_TOOL_NAME, {});
    const result = await call(tools, SAVE_USER_SKILL_TOOL_NAME, {
      title: "Too Long System",
      instructions: "x".repeat(1001),
      kind: "system",
    });
    assert.equal(result.result, "error");
    assert.match(String(result.display), /1000/);
  });
});

describe("S16 author 落盘前审核门", () => {
  before(async () => { await removeDirWithRetry(TEST_DIR); });
  after(async () => { await removeDirWithRetry(TEST_DIR); });

  it("审核干净 ⇒ 直接落盘（display 无审核注记）", async () => {
    const user = newUser();
    const tools = makeTools(user, reviewMock(REVIEW_CLEAN));
    await call(tools, LIST_SKILLS_TOOL_NAME, {});
    const result = await call(tools, SAVE_USER_SKILL_TOOL_NAME, {
      title: "Clean Draft",
      description: "干净时用。",
      instructions: "做干净的事。",
    });
    assert.equal(result.result, "success", String(result.display));
    assert.ok(!String(result.display).includes("审核"), "干净时 display 不应提审核");
  });

  it("有发现无 ack ⇒ 拒绝并附警告（不落盘）", async () => {
    const user = newUser();
    const tools = makeTools(user, reviewMock(REVIEW_DIRTY));
    await call(tools, LIST_SKILLS_TOOL_NAME, {});
    const result = await call(tools, SAVE_USER_SKILL_TOOL_NAME, {
      title: "Dirty Draft",
      description: "批量时用。",
      instructions: "搞批量。",
    });
    assert.equal(result.result, "error");
    assert.match(String(result.display), /审核发现 1 个问题/);
    assert.match(String(result.display), /review_ack=true/);
    assert.match(String(result.display), /batch/);
    assert.equal(await fse.pathExists(path.join(TEST_DIR, user, "skills")), false);
  });

  it("有发现带 ack ⇒ 落盘 + 注记", async () => {
    const user = newUser();
    const tools = makeTools(user, reviewMock(REVIEW_DIRTY));
    await call(tools, LIST_SKILLS_TOOL_NAME, {});
    const result = await call(tools, SAVE_USER_SKILL_TOOL_NAME, {
      title: "Ack Draft",
      description: "批量时用。",
      instructions: "搞批量。",
      review_ack: true,
    });
    assert.equal(result.result, "success", String(result.display));
    assert.match(String(result.display), /已知审核警告并坚持保存/);
  });

  it("无模型 ⇒ 静默跳过审核（旧行为零漂移）", async () => {
    const user = newUser();
    const tools = makeTools(user);
    await call(tools, LIST_SKILLS_TOOL_NAME, {});
    const result = await call(tools, SAVE_USER_SKILL_TOOL_NAME, {
      title: "No Model Draft",
      description: "随便用。",
      instructions: "做点事。",
    });
    assert.equal(result.result, "success", String(result.display));
    assert.ok(!String(result.display).includes("审核"));
  });

  it("dry_run 跑审核但只带回含糊（不拦）：模型用它澄清，落盘门仍在真存时", async () => {
    const user = newUser();
    const REVIEW_AMBIGUOUS = JSON.stringify({
      conflicts: [],
      ambiguities: [{ userTerm: "建成页面", candidates: ["介绍页", "练习页", "测验页"], clarifyingQuestion: "要建成哪种页面？" }],
      unexecutable: [],
      surfaces: ["page"],
    });
    const tools = makeTools(user, reviewMock(REVIEW_AMBIGUOUS));
    await call(tools, LIST_SKILLS_TOOL_NAME, {});
    const result = await call(tools, SAVE_USER_SKILL_TOOL_NAME, {
      title: "Ambiguous Draft",
      description: "学完建成页面时用。",
      instructions: "帮用户建页。",
      dry_run: true,
    });
    assert.equal(result.result, "success", "含糊不拦 dry_run");
    const data = result.data as { ambiguities?: Array<Record<string, unknown>> };
    assert.ok(Array.isArray(data.ambiguities), "dry_run 应带回 ambiguities 供模型澄清");
    assert.equal(data.ambiguities?.length, 1);
    assert.equal(data.ambiguities?.[0]?.userTerm, "建成页面");
    assert.match(String(result.display), /含糊|哪种页面/, "display 应提示模型先澄清");
  });

  it("dry_run 无模型时不带含糊（旧行为零漂移）", async () => {
    const user = newUser();
    const tools = makeTools(user);
    await call(tools, LIST_SKILLS_TOOL_NAME, {});
    const result = await call(tools, SAVE_USER_SKILL_TOOL_NAME, {
      title: "Dry Draft",
      description: "看看用。",
      instructions: "看看。",
      dry_run: true,
    });
    assert.equal(result.result, "success");
    assert.ok(!String(result.display).includes("审核"), "无模型时 dry_run 不应提审核");
  });

  it("S17：审核跑过即记 author_skill_review 事件（干净 gated=false）", async () => {
    const user = newUser();
    const tools = makeSkillAuthoringTools({
      userId: user,
      dataDir: TEST_DIR,
      skillsService: new SkillsService(TEST_DIR),
      skillReviewModelOverride: reviewMock(REVIEW_CLEAN),
      parentTraceCtx: { traceId: "t-ev1", spanId: "s1", depth: 0 },
      sessionId: "sess-ev1",
    } as unknown as ToolContext);
    await call(tools, LIST_SKILLS_TOOL_NAME, {});
    await call(tools, SAVE_USER_SKILL_TOOL_NAME, {
      title: "Event Draft",
      description: "事件用。",
      instructions: "做点事。",
    });
    const rows = await readAgentFile(TEST_DIR, user, "sess-ev1");
    const ev = rows.find((r) => r["event"] === "author_skill_review") as Record<string, unknown> | undefined;
    assert.ok(ev, "应记 author_skill_review 事件");
    assert.equal(ev["draft_title"], "Event Draft");
    assert.equal(ev["gated"], false);
    assert.ok(typeof ev["concepts_version"] === "number");
  });

  it("S17：拦下时事件 gated=true 且带冲突对", async () => {
    const user = newUser();
    const tools = makeSkillAuthoringTools({
      userId: user,
      dataDir: TEST_DIR,
      skillsService: new SkillsService(TEST_DIR),
      skillReviewModelOverride: reviewMock(REVIEW_DIRTY),
      parentTraceCtx: { traceId: "t-ev2", spanId: "s1", depth: 0 },
      sessionId: "sess-ev2",
    } as unknown as ToolContext);
    await call(tools, LIST_SKILLS_TOOL_NAME, {});
    await call(tools, SAVE_USER_SKILL_TOOL_NAME, {
      title: "Gated Draft",
      description: "批量时用。",
      instructions: "搞批量。",
    });
    const rows = await readAgentFile(TEST_DIR, user, "sess-ev2");
    const ev = rows.find((r) => r["event"] === "author_skill_review") as Record<string, unknown> | undefined;
    assert.ok(ev);
    assert.equal(ev["gated"], true);
    assert.deepEqual(ev["conflicts"], ["草稿⇄batch"]);
  });
});

describe("Bug2：审核 hung 住时 abort 可中断（dry_run 不卡写锁）", () => {
  before(async () => { await removeDirWithRetry(TEST_DIR); });
  after(async () => { await removeDirWithRetry(TEST_DIR); });

  /**
   * hung 住的审核模型：doGenerate 永不返回，除非 abortSignal 触发。
   * 模拟 huolilink 代理 hung 住 6 分钟的线上事故。
   */
  function hangingReviewMock(): LanguageModelV3 {
    return {
      specificationVersion: "v3",
      provider: "test",
      modelId: "hanging",
      doGenerate: async (options: { abortSignal?: AbortSignal }) => {
        await new Promise<void>((_, reject) => {
          if (options.abortSignal?.aborted) {
            reject(new Error("aborted"));
            return;
          }
          options.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        throw new Error("unreachable");
      },
    } as unknown as LanguageModelV3;
  }

  function makeToolsWithSignal(userId: string, signal: AbortSignal): Record<string, AgentToolDef> {
    return makeSkillAuthoringTools({
      userId,
      dataDir: TEST_DIR,
      skillsService: new SkillsService(TEST_DIR),
      skillReviewModelOverride: hangingReviewMock(),
      abortSignal: signal,
    } as unknown as ToolContext);
  }

  it("dry_run + 审核 hung 住 + 已 abort ⇒ 不卡住，直接抛错中断 turn（不吞成跳过）", async () => {
    const user = newUser();
    const controller = new AbortController();
    controller.abort(); // 用户已点停止
    const tools = makeToolsWithSignal(user, controller.signal);
    await call(tools, LIST_SKILLS_TOOL_NAME, {});
    const t0 = Date.now();
    await assert.rejects(
      call(tools, SAVE_USER_SKILL_TOOL_NAME, {
        title: "Abort Draft",
        description: "中断时用。",
        instructions: "做点事。",
        dry_run: true,
      }),
      /abort/i,
      "abort 后 dry_run 不得等 hung 住的审核，也不得吞成 null 继续走（用户叫停就必须停）",
    );
    assert.ok(Date.now() - t0 < 5000, `abort 后必须立即抛错，实际耗时 ${Date.now() - t0}ms`);
  });

  it("真存 + 审核 hung 住 + 中途 abort ⇒ 不卡几分钟，直接抛错中断（不落盘）", async () => {
    const user = newUser();
    const controller = new AbortController();
    const tools = makeToolsWithSignal(user, controller.signal);
    await call(tools, LIST_SKILLS_TOOL_NAME, {});
    // 100ms 后用户点停止
    setTimeout(() => controller.abort(), 100);
    const t0 = Date.now();
    await assert.rejects(
      call(tools, SAVE_USER_SKILL_TOOL_NAME, {
        title: "Mid Abort Draft",
        description: "中途中断时用。",
        instructions: "做点事。",
      }),
      /abort/i,
      "中途 abort 必须中断 hung 住的审核并抛错（不得落盘）",
    );
    assert.ok(Date.now() - t0 < 10000, `中途 abort 必须立即中断，实际耗时 ${Date.now() - t0}ms`);
    assert.equal(await fse.pathExists(path.join(TEST_DIR, user, "skills")), false, "abort 后不得落盘");
  });
});

describe("S16 skill-author 定义 T2 话术", () => {
  const text = SKILL_AUTHOR_SKILL.instructions;

  it("含 kind 一问 + 一句话指南", () => {
    assert.ok(text.includes("系统还是按需"));
    assert.ok(text.includes("短") && text.includes("每轮"));
  });

  it("判重节含系统过宽警告", () => {
    assert.ok(text.includes("系统过宽警告"));
    assert.ok(text.includes("常驻 = 每一轮都生效"));
  });

  it("能力边界是执行轮真相（非旧只读说辞）+ 系统说明", () => {
    assert.ok(!text.includes("能用的只有查询类只读工具"), "旧只读说辞必须删掉");
    assert.ok(text.includes("执行轮 = BASE 工具"));
    assert.ok(text.includes("html 链"));
    assert.ok(text.includes("≤1000 字"));
  });

  it("落盘协议含审核句（review_ack）+ dry_run 含糊先问", () => {
    assert.ok(text.includes("review_ack=true"));
    assert.ok(text.includes("审核"));
    assert.ok(text.includes("ambiguities"), "落盘协议第 2 步应要求先澄清 dry_run 带回的含糊");
  });

  it("场景细化指南：页面类型点选 + 影响面定位 + 超能力先说做不到", () => {
    assert.ok(text.includes("场景细化指南"), "应有独立一节教模型把概念翻译成点选");
    assert.ok(text.includes("介绍页") && text.includes("练习页") && text.includes("测验页"), "页面类型选项应照着 8 种体裁给");
    assert.ok(text.includes("错题本"), "应点名错题本禁手动建，不让用户选它");
    assert.ok(text.includes("影响面"), "触发条件含糊时应定位到六影响面");
  });
});
