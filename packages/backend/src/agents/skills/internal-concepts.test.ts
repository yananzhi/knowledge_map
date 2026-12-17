/**
 * internal-concepts.test.ts — 内部概念表单测（重构 S15，R8）。
 *
 * 锁：版本号存在 + 五类齐全 + 关键条目存在性（id 稳定）+ 渲染形状。
 * 不锁全文（措辞可改，改后 +1 版本号，见模块注释）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  INTERNAL_CONCEPTS,
  INTERNAL_CONCEPTS_VERSION,
  renderConceptsMarkdown,
} from "./internal-concepts.js";

describe("内部概念表（S15）", () => {
  it("版本号为正整数", () => {
    assert.ok(Number.isInteger(INTERNAL_CONCEPTS_VERSION) && INTERNAL_CONCEPTS_VERSION >= 1);
  });

  it("五类齐全且 id 唯一", () => {
    const categories = new Set(INTERNAL_CONCEPTS.map((c) => c.category));
    for (const expected of ["capability", "page", "storage", "mechanism", "surface"]) {
      assert.ok(categories.has(expected as never), `缺类别 ${expected}`);
    }
    const ids = INTERNAL_CONCEPTS.map((c) => c.id);
    assert.equal(new Set(ids).size, ids.length, "id 必须唯一");
    for (const c of INTERNAL_CONCEPTS) {
      assert.ok(c.term.length > 0 && c.definition.length > 0, `${c.id} 词条/定义非空`);
    }
  });

  it("关键条目存在性（id 稳定，改定义不改 id）", () => {
    const byId = new Map(INTERNAL_CONCEPTS.map((c) => [c.id, c]));
    const required: Array<[string, RegExp]> = [
      ["capability.02-slot-loading", /懒加载/],
      ["capability.05-planner", /7 个编排工具/],
      ["capability.06-page-gen", /ask_user/],
      ["page.01-node-types", /page:quiz/],
      ["page.02-iframe-actions", /submit_answers/],
      ["page.03-no-jump", /纯文本/],
      ["page.05-node-id", /kebab/],
      ["storage.01-quiz-localstorage", /localStorage/],
      ["mechanism.01-trigger", /语义匹配/],
      ["mechanism.03-snapshot", /冻结/],
      ["mechanism.04-system-cap", /1000/],
      ["surface.01-six", /profile/],
    ];
    for (const [id, pattern] of required) {
      const concept = byId.get(id);
      assert.ok(concept, `缺条目 ${id}`);
      assert.match(`${concept!.term}：${concept!.definition}`, pattern, `${id} 定义漂移？`);
    }
  });

  it("渲染：带版本号 + 五节标题 + 条目行", () => {
    const md = renderConceptsMarkdown();
    assert.ok(md.includes(`v${INTERNAL_CONCEPTS_VERSION}`));
    for (const title of ["能力清单", "页面约束", "存储与状态", "Skill 机制", "影响面"]) {
      assert.ok(md.includes(`### ${title}`), `缺节 ${title}`);
    }
    assert.ok(md.includes("- 主 turn 工具集（BASE）："));
  });
});
