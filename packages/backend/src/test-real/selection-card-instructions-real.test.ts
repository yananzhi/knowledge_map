import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, SkipCaseError, type RealMode } from "./_helpers.js";

/**
 * 划选引用卡片 + 每卡片要求（instruction）真机验收：
 * 两张卡片的要求分别藏在各自卡片旁（引用块外），不合并成一段尾部文本。
 * 真模型需按各自卡片内容判断并分别回复 ALPHA / BETA；配对丢失或串位时容易落入 WRONG1/WRONG2。
 * 验到：模型确实读到并遵守按卡片归属的要求；不验：UI 展示（组件与 e2e 覆盖）。
 */
describe("selection-card-instructions (real)", () => {
  it("real: each quote card pairs with its own instruction", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("selection-card-instructions", { realMode }, async (result) => {
        const text = result.steps[0]!.aiText;
        assert.match(text, /ALPHA/, `最终回复应包含卡片一的要求结果 ALPHA，实际: ${text.slice(0, 400)}`);
        assert.match(text, /BETA/, `最终回复应包含卡片二的要求结果 BETA，实际: ${text.slice(0, 400)}`);
        assert.equal(/WRONG1|WRONG2/.test(text), false, `不应出现错配分支 WRONG1/WRONG2，实际: ${text.slice(0, 400)}`);
      });
    } catch (err) {
      if (err instanceof SkipCaseError) {
        t.skip(err.message);
        return;
      }
      throw err;
    }
  });
});
