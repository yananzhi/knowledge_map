import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ShareZipManifestSchema, PlanPackageKind } from "./share.js";

/**
 * 分享包清单契约（Step 1）正交用例 C01–C16。
 *
 * 维度：kind 取值 × format_version × plan_id × page_ids × 入口（schema / upgradeManifest）。
 * 设计口径：plan/tmp/2026-09-25-learning-plan-export-import-design.md §3.1；
 *          用例矩阵：plan/tmp/2026-09-25-package-contract-orthogonal.md §3。
 */

/** 一个合法的纯子树 manifest 底稿（各用例按需覆写单个字段） */
function baseManifest(): Record<string, unknown> {
  return {
    format_version: 2,
    data_version: 1,
    root_id: "math",
    exported_at: "2026-09-25T00:00:00.000Z",
  };
}

describe("share manifest 契约 · 纯子树（C01/C02/C03/C05/C22）", () => {
  it("C01 缺 kind → 缺省 subtree（旧包新版照读）", () => {
    const parsed = ShareZipManifestSchema.parse(baseManifest());
    assert.equal(parsed.kind, "subtree");
    assert.equal(parsed.plan_id, undefined);
    assert.equal(parsed.page_ids, undefined);
  });

  it("C02 kind=subtree 显式给出 → 原样保留", () => {
    const parsed = ShareZipManifestSchema.parse({ ...baseManifest(), kind: "subtree" });
    assert.equal(parsed.kind, "subtree");
  });

  it("C03 显式 kind=subtree 的 v2 包不触发计划包必填规则", () => {
    const parsed = ShareZipManifestSchema.parse({
      ...baseManifest(),
      kind: "subtree",
      root_ids: ["math", "chinese"],
    });
    assert.deepEqual(parsed.root_ids, ["math", "chinese"]);
  });

  it("C05 kind 取值集合恰好是 subtree | plan | plan-with-pages", () => {
    assert.deepEqual([...PlanPackageKind.options], ["subtree", "plan", "plan-with-pages"]);
  });

  it("C22 未知顶层字段被 strip，不报错（向前兼容）", () => {
    const parsed = ShareZipManifestSchema.parse({ ...baseManifest(), future_field: "x" });
    assert.equal((parsed as Record<string, unknown>).future_field, undefined);
    assert.equal(parsed.kind, "subtree");
  });
});

describe("share manifest 契约 · 计划包（C06/C07/C08/C11/C12）", () => {
  it("C06 kind=plan + plan_id → 解析通过且保留 plan_id", () => {
    const parsed = ShareZipManifestSchema.parse({
      ...baseManifest(),
      kind: "plan",
      root_id: "plan:plan-abc",
      plan_id: "plan-abc",
    });
    assert.equal(parsed.kind, "plan");
    assert.equal(parsed.plan_id, "plan-abc");
    assert.equal(parsed.root_id, "plan:plan-abc");
    assert.equal(parsed.page_ids, undefined);
  });

  it("C07 kind=plan-with-pages + 空 page_ids → 合法（可空数组）", () => {
    const parsed = ShareZipManifestSchema.parse({
      ...baseManifest(),
      kind: "plan-with-pages",
      root_id: "plan:plan-abc",
      plan_id: "plan-abc",
      page_ids: [],
    });
    assert.deepEqual(parsed.page_ids, []);
  });

  it("C08 kind=plan-with-pages + 非空 page_ids → 保序原样", () => {
    const parsed = ShareZipManifestSchema.parse({
      ...baseManifest(),
      kind: "plan-with-pages",
      root_id: "plan:plan-abc",
      plan_id: "plan-abc",
      page_ids: ["math", "algebra", "geometry"],
    });
    assert.deepEqual(parsed.page_ids, ["math", "algebra", "geometry"]);
  });

  it("C11 kind=plan-with-pages 缺 page_ids → 报错且点名 page_ids", () => {
    const result = ShareZipManifestSchema.safeParse({
      ...baseManifest(),
      kind: "plan-with-pages",
      root_id: "plan:plan-abc",
      plan_id: "plan-abc",
    });
    assert.equal(result.success, false);
    const messages = result.success ? [] : result.error.issues.map((i) => i.message).join(" | ");
    assert.match(messages, /page_ids/);
  });

  it("C12 kind=plan-with-pages 同时缺 plan_id 与 page_ids → 两条规则都报", () => {
    const result = ShareZipManifestSchema.safeParse({
      ...baseManifest(),
      kind: "plan-with-pages",
      root_id: "plan:plan-abc",
    });
    assert.equal(result.success, false);
    const messages = result.success ? [] : result.error.issues.map((i) => i.message).join(" | ");
    assert.match(messages, /plan_id/);
    assert.match(messages, /page_ids/);
  });
});

describe("share manifest 契约 · 计划包必填校验（C09/C10）", () => {
  it("C09 kind=plan 缺 plan_id → 报错且点名 plan_id", () => {
    const result = ShareZipManifestSchema.safeParse({
      ...baseManifest(),
      kind: "plan",
      root_id: "plan:plan-abc",
    });
    assert.equal(result.success, false);
    const messages = result.success ? [] : result.error.issues.map((i) => i.message).join(" | ");
    assert.match(messages, /plan_id/);
  });

  it("C10 kind=plan 且 plan_id 为空串 → 等同缺失，仍报错", () => {
    const result = ShareZipManifestSchema.safeParse({
      ...baseManifest(),
      kind: "plan",
      root_id: "plan:plan-abc",
      plan_id: "",
    });
    assert.equal(result.success, false);
  });

  it("C10b kind=plan 缺 plan_id 时不得被缺省 kind 规则掩盖（subtree 规则不适用）", () => {
    // 反向护栏：确认报错确实来自 plan 规则，而不是别的必填字段缺失
    // （root_id 须与 plan_id 一致，见 root_id 交叉校验，否则是另一条规则在报错）
    const ok = ShareZipManifestSchema.safeParse({
      ...baseManifest(), kind: "plan", root_id: "plan:p1", plan_id: "p1",
    });
    assert.equal(ok.success, true);
  });
});

describe("share manifest 契约 · kind 非法值（C13/C14）", () => {
  it("C13 kind 非法字符串 → 拒绝，不得静默降级为 subtree", () => {
    const result = ShareZipManifestSchema.safeParse({ ...baseManifest(), kind: "bogus" });
    assert.equal(result.success, false);
    assert.match(result.success ? "" : result.error.issues[0]!.message, /Invalid enum value|invalid/i);
  });

  it("C14 kind 非字符串（数字）→ 拒绝", () => {
    const result = ShareZipManifestSchema.safeParse({ ...baseManifest(), kind: 7 });
    assert.equal(result.success, false);
  });

  it("C14b kind=null → 拒绝（null 不是缺省，缺省只在字段缺席时生效）", () => {
    const result = ShareZipManifestSchema.safeParse({ ...baseManifest(), kind: null });
    assert.equal(result.success, false);
  });
});

describe("share manifest 契约 · 缺省与纯度边界（C24/C25）", () => {
  it("C24 schema.parse 不修改入参：缺省填充只作用于输出，不写回输入", () => {
    const input = Object.freeze({
      format_version: 2,
      data_version: 1,
      root_id: "math",
      exported_at: "2026-09-25T00:00:00.000Z",
    });
    const before = JSON.stringify(input);
    const parsed = ShareZipManifestSchema.parse(input);
    assert.equal(JSON.stringify(input), before, "入参被修改了");
    assert.equal(parsed.kind, "subtree");
    assert.notEqual(parsed as unknown, input, "解析结果应是与入参不同的新对象");
  });

  it("C25 kind 缺失但显式给出 plan_id/page_ids 时仍按 subtree 解析（缺省 kind 不触发计划包必填规则）", () => {
    const parsed = ShareZipManifestSchema.parse({
      ...baseManifest(),
      plan_id: "p1",
      page_ids: ["math"],
    });
    assert.equal(parsed.kind, "subtree");
    assert.equal(parsed.plan_id, "p1");
    assert.deepEqual(parsed.page_ids, ["math"]);
  });
});
