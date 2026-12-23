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
  it("real: agent chooses the parent node and creates a new Markdown note directly", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("note-create", { realMode, strictToolResults: true }, async (result) => {
        const step = result.steps[0];
        assert.ok(step, "应有一轮执行结果");
        const createCalls = step.toolCalls.filter((call) => call.tool_name === "create_note");
        assert.equal(
          createCalls.length,
          1,
          `应恰好调用一次 create_note，实际调用: ${step.toolCalls.map((call) => call.tool_name).join(", ")}`,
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

        // create_note 直接创建节点并写入正文，不再留下建议文件。
        const userDir = getUserDir(result);
        const proposalDir = path.join(userDir, ".kw-notes", "proposals");
        const proposalFiles = await fse.pathExists(proposalDir)
          ? (await fse.readdir(proposalDir)).filter((name) => name.endsWith(".json"))
          : [];
        assert.equal(proposalFiles.length, 0, "直接创建不应留下 proposal 文件");
        const parentNode = (await fse.readJson(path.join(userDir, "nodes", "triangle", "node.json"))) as {
          children?: string[];
        };
        let created: { id?: string; label?: string; parent?: string; node_type?: string; note_uid?: string } | null = null;
        for (const id of parentNode.children ?? []) {
          const node = (await fse.readJson(path.join(userDir, "nodes", id, "node.json"))) as typeof created;
          if (node?.label === "面积课笔记") created = node;
        }
        assert.ok(created && created.id, "地图中应直接出现新建的笔记节点");
        assert.equal(created.parent, "triangle");
        assert.equal(created.node_type, "page:note");
        assert.ok(created.note_uid);
        const notePath = path.join(userDir, "nodes", created.id, "note.md");
        assert.equal(await fse.pathExists(notePath), true, `笔记正文应已写入: ${notePath}`);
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
