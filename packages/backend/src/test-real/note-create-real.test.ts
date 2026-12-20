import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import {
  runRealCaseAndSaveOnPass,
  getUserDir,
  SkipCaseError,
  type RealMode,
} from "./_helpers.js";

describe("note-create (real)", () => {
  it("real: agent chooses the parent node and proposes a new Markdown note", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("note-create", { realMode, strictToolResults: true }, async (result) => {
        const step = result.steps[0];
        assert.ok(step, "应有一轮执行结果");
        const createCalls = step.toolCalls.filter((call) => call.tool_name === "propose_note_create");
        assert.equal(
          createCalls.length,
          1,
          `应恰好调用一次 propose_note_create，实际调用: ${step.toolCalls.map((call) => call.tool_name).join(", ")}`,
        );
        const call = createCalls[0]!;
        assert.equal(call.result, "success", JSON.stringify(call));
        assert.equal(call.args.parent_id, "triangle", "agent 应根据用户指定的父节点传 parent_id");
        assert.equal(call.args.title, "面积课笔记");
        const markdown = String(call.args.markdown ?? "");
        assert.match(markdown, /^## /m, "正文应包含二级标题");
        assert.match(markdown, /底/);
        assert.match(markdown, /高/);
        assert.match(markdown, /除以\s*2|÷\s*2|\/\s*2|2/);
        assert.match(markdown, /例题乙/);
        assert.equal(
          step.toolCalls.some((item) => item.tool_name === "create_node"),
          false,
          "新建 Markdown 笔记不应调用通用 create_node 代建",
        );

        // 建议已落盘到 .kw-notes/proposals，但尚未真正建节点（应用由界面完成）。
        const userDir = getUserDir(result);
        const proposalDir = path.join(userDir, ".kw-notes", "proposals");
        const files = (await fse.pathExists(proposalDir))
          ? (await fse.readdir(proposalDir)).filter((name) => name.endsWith(".json"))
          : [];
        assert.equal(files.length, 1, "应生成且只生成一条新建建议");
        const proposal = (await fse.readJson(path.join(proposalDir, files[0]!))) as {
          kind?: string;
          parentId?: string;
          parentLabel?: string;
          title?: string;
        };
        assert.equal(proposal.kind, "create");
        assert.equal(proposal.parentId, "triangle");
        assert.equal(proposal.parentLabel, "三角形");
        assert.equal(proposal.title, "面积课笔记");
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
