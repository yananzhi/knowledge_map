import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import {
  assertFinalWorkspace,
  listWorkspaceFiles,
  globToRegExp,
  type WorkspaceExpectation,
} from "./workspace-expectation.js";

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, ...rel.split("/"));
    await fse.ensureDir(path.dirname(full));
    await fse.writeFile(full, content, "utf-8");
  }
}

describe("listWorkspaceFiles / globToRegExp (P1-7)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fse.mkdtemp(path.join(os.tmpdir(), "ws-"));
  });
  afterEach(async () => {
    await removeDirWithRetry(dir);
  });

  it("递归枚举相对 posix 路径并排序", async () => {
    await writeTree(dir, { "b/x.json": "{}", "a.json": "{}", "b/a.json": "{}" });
    assert.deepEqual(await listWorkspaceFiles(dir), ["a.json", "b/a.json", "b/x.json"]);
  });

  it("glob：* 不跨目录，** 跨目录", () => {
    assert.ok(globToRegExp("nodes/*/node.json").test("nodes/math/node.json"));
    assert.ok(!globToRegExp("nodes/*/node.json").test("nodes/a/b/node.json"));
    assert.ok(globToRegExp("traces/**").test("traces/agents/x.jsonl"));
    assert.ok(!globToRegExp("*.json").test("a/b.json"));
  });
});

describe("assertFinalWorkspace (P1-7)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fse.mkdtemp(path.join(os.tmpdir(), "ws-"));
    await writeTree(dir, {
      "map.json": "{\"children\":[]}",
      "nodes/math/node.json": "{\"id\":\"math\"}",
      "nodes/math-fraction/node.json": "{\"id\":\"math-fraction\"}",
      "chat-sessions/s_1.json": "{}",
      "run-result.json": "{}",
    });
  });
  afterEach(async () => {
    await removeDirWithRetry(dir);
  });

  const baseSpec: WorkspaceExpectation = {
    present: ["map.json", "nodes/math/node.json", "nodes/math-fraction/node.json"],
    identical: { "nodes/math/node.json": "{\"id\":\"math\"}" },
  };

  it("终态相符 → 通过", async () => {
    await assertFinalWorkspace(dir, baseSpec);
  });

  it("缺文件 → 报 missing", async () => {
    await assert.rejects(
      assertFinalWorkspace(dir, { present: ["nodes/nope/node.json"] }),
      /missing: nodes\/nope\/node\.json/,
    );
  });

  it("多出未声明文件 → 报 undeclared（默认忽略之外）", async () => {
    await writeTree(dir, { "nodes/evil/x.html": "x" });
    await assert.rejects(
      assertFinalWorkspace(dir, baseSpec),
      /undeclared files \(1\): nodes\/evil\/x\.html/,
    );
  });

  it("挥发物（sessions/traces/run-result/config）默认豁免", async () => {
    await writeTree(dir, {
      "config.json": "{\"api_key\":\"SECRET\"}",
      "traces/t.jsonl": "{}",
      "sessions/s.json": "{}",
    });
    await assertFinalWorkspace(dir, baseSpec);
  });

  it("必须不存在的文件出现了 → 报 must be absent", async () => {
    await assertFinalWorkspace(dir, { ...baseSpec, absent: ["nodes/_trash.json"] });
    await writeTree(dir, { "nodes/_trash.json": "{}" });
    await assert.rejects(
      assertFinalWorkspace(dir, { ...baseSpec, absent: ["nodes/_trash.json"] }),
      /must be absent: nodes\/_trash\.json/,
    );
  });

  it("identical 内容不一致 → 报行号", async () => {
    await assert.rejects(
      assertFinalWorkspace(dir, {
        identical: { "nodes/math/node.json": "{\"id\":\"other\"}" },
      }),
      /content differs: nodes\/math\/node\.json \(first diff L1\)/,
    );
  });

  it("presentGlobs 结构性声明 + 零命中即红", async () => {
    const spec = { present: ["map.json"], presentGlobs: ["nodes/*/node.json"] };
    await assertFinalWorkspace(dir, spec);
    await assert.rejects(
      assertFinalWorkspace(dir, { ...spec, presentGlobs: ["nodes/*/nothing.json"] }),
      /glob matched nothing/,
    );
  });
});
