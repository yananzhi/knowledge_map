/**
 * 102-electricity-visual-review-real.test.ts — 1:1 E2E：整条截图视觉审核回路真实跑通。
 *
 * 对应 DEV 会话 s_20261006_200246_755（电流电压电阻学习页制作）：
 * DEV 那次截图跑了，但 critic 返回空内容 ⇒ `degraded / critic-unparsable`，
 * 等于完全没审，且 UI 毫无提示。
 *
 * 本用例断言回路真正产出**可解析的评审结论**（而不仅是"跑过"）：
 *   建页（HTML 落盘）→ 截图 → critic 返回可解析 JSON → `_visual_review.json` 落盘且 status=reviewed
 *
 * 成本说明：每次运行都走真实 LLM（page-gen + critic）+ 真实 Chromium 截图，
 * 所以默认 `force-real`（保证每次都是活体验证，不回放）。需要：
 *   - `test-config.json` 的 real_llm 配好 key（gitignored，不进仓库）
 *   - 该模型 `vision === true`（否则门禁直接 critic-unavailable 跳过）
 *   - 本机有 Playwright Chromium（`ms-playwright`）
 *
 * 迁移记录（2026-10-16）：原用老 `runRealCase`（**不写回 sidecar**），导致其 sidecar 永远停在
 * 旧版、每次 only-cached 必 HeaderDriftError，refresh 刷多少轮都治不了。改 `runRealCaseAndSaveOnPass`
 * 后语义不变（仍是活体验证），但补上了「断言全过才写盘」的写回通道。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { runRealCaseAndSaveOnPass, getUserDir, SkipCaseError } from "./_helpers.js";
import type { RealMode } from "./_helpers.js";
import { readVisualReviewReport } from "../agents/visual-review/pipeline/store.js";

describe("102R: 电流电压电阻学习页 · 截图视觉审核回路（real LLM + real Chromium）", () => {
  it("单轮建页并产出可解析的视觉评审报告", async (t) => {
    // 本用例的意义就是活体验证：默认 force-real，保证每次都真跑，不回放。
    // 仍尊重环境变量覆盖（例如有人想在 only-cached 下跳过）。
    const realMode = (process.env.TEST_REAL_MODE ?? "force-real") as RealMode;
    try {
      await runRealCaseAndSaveOnPass(
        "102-electricity-visual-review",
        {
          realMode,
          introGenerationMode: "single-file",
          visualReview: true,
          visualReviewMode: "always",
        },
        async (result) => {
          const userDir = getUserDir(result);

          // 1) 页面真的建出来了（回路的前提：有东西可审）
          const nodesDir = path.join(userDir, "nodes");
          const nodeIds = await fse.readdir(nodesDir);
          const htmlHits: Array<{ nodeId: string; file: string; size: number }> = [];
          for (const nodeId of nodeIds) {
            let files: string[] = [];
            try {
              files = await fse.readdir(path.join(nodesDir, nodeId));
            } catch { continue; }
            for (const f of files.filter((x) => x.endsWith(".html"))) {
              const st = await fse.stat(path.join(nodesDir, nodeId, f));
              if (st.size > 1000) htmlHits.push({ nodeId, file: f, size: st.size });
            }
          }
          assert.ok(htmlHits.length >= 1, `应至少生成一个有实质内容的 HTML 页面`);

          // 2) 视觉审核报告真的落盘了（回路跑到的证据）
          const reports: Array<{ nodeId: string; report: Awaited<ReturnType<typeof readVisualReviewReport>> }> = [];
          for (const nodeId of nodeIds) {
            const rep = await readVisualReviewReport(result.dataDir, result.userId, nodeId);
            if (rep !== null) reports.push({ nodeId, report: rep });
          }
          assert.ok(reports.length >= 1, "应至少有一个节点的 _visual_review.json 落盘");

          // 3) 评审结论可解析且不是"没审"——这正是 DEV 事故（critic-unparsable）的回归锁
          for (const { nodeId, report } of reports) {
            assert.equal(report!.status, "reviewed", `节点 ${nodeId} 的报告 status 应为 reviewed（不是 skipped）`);
            assert.ok(
              report!.outcome === "pass" || report!.outcome === "fixed" || report!.outcome === "issues-remain",
              `节点 ${nodeId} 的 outcome 应是真实评审结论，实际 outcome=${report!.outcome} ` +
                `skipReason=${(report as { skipReason?: string }).skipReason ?? "-"} ` +
                `degradeReason=${(report as { degradeReason?: string }).degradeReason ?? "-"}`,
            );
            assert.ok(Array.isArray(report!.findings), `节点 ${nodeId} 的 findings 必须是数组（可解析）`);
          }
        },
      );
    } catch (e) {
      if (e instanceof SkipCaseError) {
        t.skip(e.message);
        return;
      }
      throw e;
    }
  });
});
