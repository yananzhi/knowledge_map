import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assertThenSave } from "./deferred-save.js";

describe("assertThenSave (P0-2: 断言先行、写盘在后)", () => {
  it("断言全过 → 调 saveRecording", async () => {
    let saved = 0;
    await assertThenSave({ saveRecording: async () => { saved++; } }, () => {});
    assert.equal(saved, 1);
  });

  it("断言抛错 → 不写盘，错误原样向上传播", async () => {
    let saved = 0;
    await assert.rejects(
      () => assertThenSave({ saveRecording: async () => { saved++; } }, () => {
        throw new Error("方差失败");
      }),
      /方差失败/,
    );
    assert.equal(saved, 0, "断言失败时录制不得被覆盖");
  });

  it("异步断言抛错同样不写盘", async () => {
    let saved = 0;
    await assert.rejects(
      () => assertThenSave({ saveRecording: async () => { saved++; } }, async () => {
        await Promise.resolve();
        throw new Error("async 失败");
      }),
      /async 失败/,
    );
    assert.equal(saved, 0);
  });

  it("断言按序在写盘之前执行（顺序契约）", async () => {
    const order: string[] = [];
    await assertThenSave({ saveRecording: async () => { order.push("save"); } }, () => {
      order.push("assert");
    });
    assert.deepEqual(order, ["assert", "save"]);
  });

  it("无 saveRecording（非 deferSave / 无录制步）→ 静默跳过，不抛错", async () => {
    await assertThenSave({}, () => {});
  });

  it("断言失败且无 saveRecording → 仍抛原错误（不被吞）", async () => {
    await assert.rejects(
      () => assertThenSave({}, () => { throw new Error("boom"); }),
      /boom/,
    );
  });
});
