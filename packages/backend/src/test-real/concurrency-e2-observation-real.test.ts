import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runRealCaseAndSaveOnPass, SkipCaseError, type RealMode } from "./_helpers.js";
import { MapService } from "../services/map-service.js";

describe("concurrency-e2-observation (real LLM, stage 4 observation gate)", () => {
  it("real: stale C-domain observation rejected and re-read succeeds; S-domain parent change preserved", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    let injectedStep0 = false;
    let injectedStep1 = false;
    let sawStaleRejection = false;
    let sawSuccessfulUpdateAfterStale = false;
    try {
      await runRealCaseAndSaveOnPass(
        "concurrency-e2-observation",
        {
          realMode,
          onToolExecuted: async (info, ctx) => {
            const mapService = new MapService(ctx.dataDir);
            if (
              ctx.stepIndex === 0 &&
              info.toolName === "get_node" &&
              !injectedStep0
            ) {
              injectedStep0 = true;
              const node = await mapService.readNode(ctx.userId, "reading-e2");
              node.status = "need_review";
              await mapService.writeNode(ctx.userId, node);
            }
            if (ctx.stepIndex === 0 && info.toolName === "update_node") {
              if (!info.success && (info.display ?? "").includes("STALE_VERSION")) {
                sawStaleRejection = true;
              }
              if (sawStaleRejection && info.success) {
                sawSuccessfulUpdateAfterStale = true;
              }
            }
            if (
              ctx.stepIndex === 1 &&
              info.toolName === "get_node" &&
              !injectedStep1
            ) {
              injectedStep1 = true;
              await mapService.moveNode(ctx.userId, "reading-e2", "math");
            }
          },
        },
        async (result) => {
          const userDir = path.join(result.dataDir, result.userId);
          const node = await fse.readJson(
            path.join(userDir, "nodes", "reading-e2", "node.json"),
          );
          assert.equal(injectedStep0, true, "must inject concurrent C-domain write after first get_node");
          assert.equal(injectedStep1, true, "must inject concurrent parent move after second-step get_node");
          assert.equal(sawStaleRejection, true, "first update_node must be rejected by stale observation");
          assert.equal(
            sawSuccessfulUpdateAfterStale,
            true,
            "agent must re-read and then update_node successfully",
          );
          assert.equal(node.label, "E2观察标签二", "final label from the second step");
          assert.equal(node.status, "need_review", "concurrent C-domain status change must be preserved");
          assert.equal(node.parent, "math", "concurrent parent edge change must be preserved");
        },
      );
    } catch (err) {
      if (err instanceof SkipCaseError) {
        t.skip(err.message);
        return;
      }
      throw err;
    }
  });
});
