import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { shouldPersistRecording, shouldWarnNoWrite, noWriteWarning } from "./recording-model.js";

describe("shouldPersistRecording (P0-1/P0-3: 写盘只属于显式 record / refresh)", () => {
  it("force-real-and-record + 有新录制步 → 写盘", () => {
    assert.equal(
      shouldPersistRecording({ realMode: "force-real-and-record", recordedSteps: 2, existingSteps: 0 }),
      true,
    );
  });

  it("force-real-and-record 但零新录制步 → 不写盘（别用空 steps 覆盖旧录制）", () => {
    assert.equal(
      shouldPersistRecording({ realMode: "force-real-and-record", recordedSteps: 0, existingSteps: 3 }),
      false,
    );
  });

  it("mixed-cache-test + 失配打真机 → 不写盘（只验行为）", () => {
    assert.equal(
      shouldPersistRecording({ realMode: "mixed-cache-test", recordedSteps: 2, existingSteps: 2 }),
      false,
    );
  });

  it("refresh + 有既有录制 → 写盘（只更新 hash）；无既有录制 → 不写", () => {
    assert.equal(
      shouldPersistRecording({ realMode: "refresh", recordedSteps: 0, existingSteps: 1 }),
      true,
    );
    assert.equal(
      shouldPersistRecording({ realMode: "refresh", recordedSteps: 0, existingSteps: 0 }),
      false,
    );
  });

  it("only-cached / force-real → 不写盘", () => {
    assert.equal(
      shouldPersistRecording({ realMode: "only-cached", recordedSteps: 0, existingSteps: 1 }),
      false,
    );
    assert.equal(
      shouldPersistRecording({ realMode: "force-real", recordedSteps: 0, existingSteps: 1 }),
      false,
    );
  });
});

describe("shouldWarnNoWrite (P0-1: 打了真机却不写盘必须显式警告)", () => {
  it("mixed 失配真机（有新 rounds、不可写）→ 警告", () => {
    assert.equal(shouldWarnNoWrite("real", 2, false), true);
  });

  it("回放/跳过（零新 rounds）→ 不警告", () => {
    assert.equal(shouldWarnNoWrite("real", 0, false), false);
  });

  it("record/refresh 正常写盘 → 不警告", () => {
    assert.equal(shouldWarnNoWrite("real", 2, true), false);
  });

  it("mock 模式 → 永不警告", () => {
    assert.equal(shouldWarnNoWrite("mock", 2, false), false);
  });

  it("文案含用例 id、当前模式与两条出路（record/refresh）", () => {
    const msg = noWriteWarning("02-create-fraction-node", "mixed-cache-test");
    assert.ok(msg.includes("02-create-fraction-node"));
    assert.ok(msg.includes("mixed-cache-test"));
    assert.ok(msg.includes("test:real:record"));
    assert.ok(msg.includes("test:real:refresh"));
  });
});
