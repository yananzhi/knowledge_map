/**
 * selfcheck/registry.test.ts — 注册表约束 + Finding 结构校验。
 *
 * 覆盖用户拍板的放宽契约：
 *  - 有工具走强契约（tool 非空 + args 对象 + recheck）；
 *  - 无工具走可读性契约（detail ≥20 字 / manualGuide ≥10 字）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  _clearSelfcheckRegistry,
  getProbe,
  getRepairs,
  registerProbe,
  registerRepair,
  validateFinding,
} from "./registry.js";
import type { SelfcheckFinding, SelfcheckProbe } from "./types.js";

function makeProbe(id: string): SelfcheckProbe {
  return {
    id,
    category: "test",
    level: "warn",
    title: `probe ${id}`,
    readOnly: true,
    run: async () => [],
  };
}

describe("selfcheck registry", () => {
  it("探针必须 readOnly:true，否则拒绝注册", () => {
    _clearSelfcheckRegistry();
    const bad = { ...makeProbe("X1"), readOnly: false } as unknown as SelfcheckProbe;
    assert.throws(() => registerProbe(bad), /readOnly/);
    assert.equal(getProbe("X1"), undefined);
  });

  it("有工具的修复必须 needsSnapshot:true", () => {
    _clearSelfcheckRegistry();
    registerProbe(makeProbe("A4"));
    assert.throws(
      () =>
        registerRepair({
          checkId: "A4",
          kind: "archive",
          toolName: "archive_page",
          needsConfirm: true,
          needsSnapshot: false,
        }),
      /needsSnapshot/,
    );
    registerRepair({
      checkId: "A4",
      kind: "archive",
      toolName: "archive_page",
      needsConfirm: true,
      needsSnapshot: true,
    });
    assert.equal(getRepairs("A4").length, 1);
  });

  it("无工具的修复必须附 manualGuide", () => {
    _clearSelfcheckRegistry();
    assert.throws(
      () => registerRepair({ checkId: "C1", kind: "manual", needsConfirm: true, needsSnapshot: false }),
      /manualGuide/,
    );
    registerRepair({
      checkId: "C1",
      kind: "manual",
      manualGuide: "请按手册步骤处理，至少十字说明",
      needsConfirm: true,
      needsSnapshot: false,
    });
    assert.equal(getRepairs("C1").length, 1);
  });

  it("validateFinding：有 toolHint 走强契约，无 fix 走可读性契约", () => {
    const strong: SelfcheckFinding = {
      checkId: "A4",
      level: "warn",
      title: "孤儿页",
      detail: "节点 demo 磁盘顶层有 1 个未登记页面：bak.html。",
      evidence: { nodeId: "demo", diskFile: "bak.html" },
      fix: {
        fixability: "A",
        toolHint: { tool: "archive_page", args: { nodeId: "demo", filenames: ["bak.html"] } },
        recheck: { probe: "A4", expect: "差值为 0" },
      },
    };
    assert.deepEqual(validateFinding(strong), []);

    const weak: SelfcheckFinding = {
      checkId: "C9",
      level: "info",
      title: "纯提示",
      detail: "短",
      evidence: {},
    };
    assert.ok(validateFinding(weak).some((e) => e.includes("human-readable")));

    const readable: SelfcheckFinding = {
      checkId: "C9",
      level: "info",
      title: "纯提示",
      detail: "节点 demo 的附属文件缺失位置明确：请打开 nodes/demo/ 核对后手工补齐。",
      evidence: { nodeId: "demo" },
    };
    assert.deepEqual(validateFinding(readable), []);
  });
});
