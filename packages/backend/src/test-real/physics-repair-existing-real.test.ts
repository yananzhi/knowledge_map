import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { getUserDir, runRealCase, type RealMode } from "./_helpers.js";
import { MapService } from "../services/map-service.js";

describe("修复已有物理精讲（真实 LLM）", () => {
  it("保留已有子页面并补充真实子节点", { timeout: 1_800_000 }, async () => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    const result = await runRealCase("physics-repair-existing", { realMode, deferSave: true });
    const calls = result.steps.flatMap((step) => step.toolCalls);
    assert.ok(calls.some((call) => call.tool_name === "activate_skill" && call.args.skill === "physics-station-teaching" && call.result === "success"));
    assert.ok(calls.some((call) => call.tool_name === "reorder_physics_children" && call.result === "success"), "应按教学顺序调整已有子节点");
    const userDir = getUserDir(result);
    const maps = new MapService(result.dataDir);
    const background = calls.some((call) => call.tool_name === "start_batch" && call.result === "success");
    const deadline = Date.now() + (background ? 1_500_000 : 1);
    let found = false;
    let ordered = false;
    do {
      const map = await maps.readFullMap(result.userId);
      const parent = map.nodes.gravity;
      const original = map.nodes["gravity-direction"];
      if (parent?.children.includes("gravity-direction") && original?.html_files.length) {
        const oldPage = await fse.readFile(path.join(userDir, "nodes", "gravity-direction", original.html_files[0]), "utf8");
        let newPages = 0;
        for (const id of parent.children.filter((child) => child !== "gravity-direction")) {
          const node = map.nodes[id];
          if (node?.html_files.length && await fse.pathExists(path.join(userDir, "nodes", id, node.html_files[0]))) newPages++;
        }
        const conceptIndex = parent.children.findIndex((id) => /认识重力|什么是重力|重力是什么|重力的概念/.test(map.nodes[id]?.label ?? ""));
        const directionIndex = parent.children.indexOf("gravity-direction");
        ordered = conceptIndex >= 0 && conceptIndex < directionIndex;
        if (oldPage.includes("悬挂铅垂线") && newPages >= 1 && ordered) { found = true; break; }
      }
      if (background) await new Promise((resolve) => setTimeout(resolve, 10_000));
    } while (Date.now() < deadline);
    assert.ok(found, `应保留原页面并补出子页面，重力概念应排在原有重力方向之前；顺序正确=${ordered}`);
    await result.saveRecording?.();
  });
});
