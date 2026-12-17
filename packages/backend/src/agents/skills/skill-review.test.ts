/**
 * skill-review.test.ts — 隔离评审（B0 Skill 地基）TDD 确认用例。
 *
 * 只覆盖本次新增的 loader.ts / activate-skill-tool.ts。
 * 每条用例断言“正确行为”：FAIL = 怀疑的 bug 真实存在（随后修代码），
 * PASS = 怀疑不成立（保留为回归用例）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createSkillRegistry } from "./loader.js";
import { makeActivateSkillTool, ACTIVATE_SKILL_TOOL_NAME } from "./activate-skill-tool.js";
import type { SkillDefinition } from "./types.js";

function def(name: string, description = `${name} description`): SkillDefinition {
  return { manifest: { name, description, version: 1 }, instructions: `${name} instructions` };
}

function registryWithLearning() {
  const registry = createSkillRegistry();
  registry.register(def("learning", "系统学习某个主题"));
  return registry;
}

describe("review/loader: 注册名规范化（边界 1）", () => {
  it("前后带空白的注册名应抛错（否则 get 精确匹配永远失配，出现分裂键）", () => {
    const registry = createSkillRegistry();
    assert.throws(() => registry.register(def(" learning ")), /whitespace|name/);
  });
});

describe("review/loader: 非字符串 manifest（类型安全 3）", () => {
  it("数字 name 应抛文档化 Error（非裸 TypeError: trim is not a function）", () => {
    const registry = createSkillRegistry();
    const bad = { manifest: { name: 42, description: "d", version: 1 }, instructions: "i" };
    assert.throws(() => registry.register(bad as unknown as SkillDefinition), /non-empty manifest\.name/);
  });

  it("数字 description 应抛文档化 Error（非裸 TypeError）", () => {
    const registry = createSkillRegistry();
    const bad = { manifest: { name: "x", description: 42, version: 1 }, instructions: "i" };
    assert.throws(() => registry.register(bad as unknown as SkillDefinition), /non-empty description/);
  });
});

describe("review/loader: 拷贝语义（状态 4 / 与注释不一致 6）", () => {
  it("注册后修改原对象不应影响注册表（注释承诺“返回拷贝，外部修改不影响”）", () => {
    const registry = createSkillRegistry();
    const original = def("learning", "first");
    registry.register(original);
    (original.manifest as { description: string }).description = "MUTATED";
    assert.equal(registry.get("learning")?.manifest.description, "first");
  });

  it("修改 list()[0] 不应影响注册表", () => {
    const registry = createSkillRegistry();
    registry.register(def("learning", "first"));
    (registry.list()[0].manifest as { description: string }).description = "MUTATED";
    assert.equal(registry.get("learning")?.manifest.description, "first");
  });

  it("修改 get() 返回对象不应影响注册表", () => {
    const registry = createSkillRegistry();
    registry.register(def("learning", "first"));
    (registry.get("learning")!.manifest as { description: string }).description = "MUTATED";
    assert.equal(registry.get("learning")?.manifest.description, "first");
  });
});

describe("review/loader: manifest 渲染注入（边界 1）", () => {
  it("description 含换行时仍每 skill 一行（不伪造条目行）", () => {
    const registry = createSkillRegistry();
    registry.register(def("learning", "第一行\n- forged: 伪造条目"));
    const section = registry.buildManifestSection();
    const lines = section.split("\n");
    assert.equal(lines.length, 2);
    // 伪造内容被压到同一行内，无法伪装成独立条目行
    assert.ok(lines.every((l, i) => i === 0 || l.startsWith("- learning:")));
  });
});

describe("review/tool: 输入空白容忍（边界 1）", () => {
  it("前后带空白的 skill 名应激活成功（LLM 空白误差不应判未知 Skill）", async () => {
    const tools = makeActivateSkillTool(registryWithLearning());
    const result = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({
      skill: "  learning  ",
      reason: "用户要系统学习",
    });
    assert.equal(result.success, true);
    assert.equal(result.result, "success");
  });

  it("纯空白 reason 应返回 error（无效回放归因不应记为成功激活）", async () => {
    const tools = makeActivateSkillTool(registryWithLearning());
    const result = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "learning", reason: "   " });
    assert.equal(result.success, false);
    assert.equal(result.result, "error");
  });

  it("纯空白 skill 应返回参数校验 error（而非未知 Skill error）", async () => {
    const tools = makeActivateSkillTool(registryWithLearning());
    const result = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "   ", reason: "想学" });
    assert.equal(result.success, false);
    assert.equal(result.result, "error");
    assert.ok((result.display ?? "").includes("参数校验"));
  });
});

describe("review/tool: 激活状态机（状态转移 4）", () => {
  it("onActivated 首调抛错不应污染幂等集合：重试成功时 already_active=false", async () => {
    let fail = true;
    const tools = makeActivateSkillTool(registryWithLearning(), {
      onActivated: () => {
        if (fail) throw new Error("boom");
      },
    });
    const execute = tools[ACTIVATE_SKILL_TOOL_NAME].execute;
    const first = await execute({ skill: "learning", reason: "第一次" });
    assert.equal(first.success, false);
    fail = false;
    const second = await execute({ skill: "learning", reason: "第二次" });
    assert.equal(second.success, true);
    assert.equal((second.data as { already_active?: unknown }).already_active, false);
  });
});

describe("review/tool: 注册表异常路径（遗漏的错误路径 2）", () => {
  it("registry.get 抛错时返回 error 型 ToolResult（不向外 reject）", async () => {
    const throwingRegistry = {
      get: () => {
        throw new Error("db gone");
      },
      list: () => [],
      register: () => {},
      buildManifestSection: () => "",
    };
    const tools = makeActivateSkillTool(throwingRegistry);
    const result = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "learning", reason: "想学" });
    assert.equal(result.success, false);
    assert.equal(result.result, "error");
    assert.ok((result.display ?? "").includes("db gone"));
  });

  it("异步 onActivated 拒绝时转为 error 结果（await 缺失会导致误报成功+未处理拒绝）", async () => {
    const tools = makeActivateSkillTool(registryWithLearning(), {
      onActivated: (async () => {
        throw new Error("async boom");
      }) as unknown as () => void,
    });
    const result = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "learning", reason: "想学" });
    assert.equal(result.success, false);
    assert.equal(result.result, "error");
    assert.ok((result.display ?? "").includes("async boom"));
  });
});

describe("review/tool: 并发与实例复用（并发/时序 5）", () => {
  it("regression: 并发两次激活都成功且回调恰调两次（同步临界区无交错 hazard）", async () => {
    let calls = 0;
    const tools = makeActivateSkillTool(registryWithLearning(), {
      onActivated: () => {
        calls++;
      },
    });
    const execute = tools[ACTIVATE_SKILL_TOOL_NAME].execute;
    const [a, b] = await Promise.all([
      execute({ skill: "learning", reason: "A" }),
      execute({ skill: "learning", reason: "B" }),
    ]);
    assert.equal(a.success, true);
    assert.equal(b.success, true);
    assert.equal(calls, 2);
  });

  it("regression: 同实例重复激活报 already_active=true（实例级状态；跨会话/跨用户不得复用同一工具实例）", async () => {
    const tools = makeActivateSkillTool(registryWithLearning());
    const execute = tools[ACTIVATE_SKILL_TOOL_NAME].execute;
    await execute({ skill: "learning", reason: "A" });
    const second = await execute({ skill: "learning", reason: "B" });
    assert.equal((second.data as { already_active?: unknown }).already_active, true);
  });
});

describe("review/tool: 运行时输入与 schema 惯例（类型安全 3 / 不一致 6）", () => {
  it("regression: rawArgs 为 null/undefined 时返回 error（不抛错）", async () => {
    const tools = makeActivateSkillTool(registryWithLearning());
    const execute = tools[ACTIVATE_SKILL_TOOL_NAME].execute;
    for (const raw of [null, undefined]) {
      const result = await execute(raw as unknown as Record<string, unknown>);
      assert.equal(result.success, false);
      assert.equal(result.result, "error");
    }
  });

  it("regression: 多余属性被忽略仍成功（与 map-tools 系 zod 非 strict 惯例一致）", async () => {
    const tools = makeActivateSkillTool(registryWithLearning());
    const result = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({
      skill: "learning",
      reason: "想学",
      extra: "ignored",
    });
    assert.equal(result.success, true);
    assert.equal(result.result, "success");
  });

  it("regression: 未知 Skill 文案用「」引名并提示可用列表（与 map-tools「节点X不存在」风格一致）", async () => {
    const tools = makeActivateSkillTool(registryWithLearning());
    const result = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "research", reason: "想调研" });
    assert.equal(result.result, "error");
    assert.ok((result.display ?? "").includes("「research」"));
    assert.ok((result.display ?? "").includes("learning"));
  });
});
