import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import { MapService } from "../../services/map-service.js";
import { resetAllMapRuntimeStatesForTests } from "../../services/concurrency/runtime-state.js";
import { readHtmlBodyFromDisk } from "../html-io.js";
import { buildSubAgentHtmlTools } from "./shared-html-tools.js";
import { buildEditHtmlTool } from "./edit-html-tool.js";
import { SubAgentHtmlObservation } from "./html-observation.js";

const prevMode = process.env.KW_CONCURRENCY_MODE;

describe("subagent HTML observation gate (T15)", () => {
  let root: string;
  let svc: MapService;
  let htmlPath: string;
  const userId = "user1";
  const nodeId = "page-obs";
  const htmlFile = "page-obs.html";

  beforeEach(async () => {
    process.env.KW_CONCURRENCY_MODE = "domain";
    root = await fse.mkdtemp(path.join(os.tmpdir(), "kw-subagent-obs-"));
    resetAllMapRuntimeStatesForTests();
    svc = new MapService(root);
    await svc.initUser(userId, [{ id: "math", label: "数学" }]);
    await svc.addNode(userId, "math", { id: nodeId, label: "观察页" });
    await svc.addHtmlFile(
      userId,
      nodeId,
      htmlFile,
      "<html><head><title>t</title></head><body><p>old</p></body></html>",
    );
    htmlPath = path.join(root, userId, "nodes", nodeId, htmlFile);
  });

  afterEach(async () => {
    if (prevMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
    else process.env.KW_CONCURRENCY_MODE = prevMode;
    resetAllMapRuntimeStatesForTests();
    await removeDirWithRetry(root);
  });

  function makeSubagent() {
    const observation = new SubAgentHtmlObservation();
    const readTools = buildSubAgentHtmlTools(
      async () => readHtmlBodyFromDisk(htmlPath),
      { onRead: () => observation.recordFile(userId, nodeId, htmlPath) },
    );
    const editTool = buildEditHtmlTool({
      htmlPath,
      nodeDir: path.join(root, userId, "nodes", nodeId),
      nodeId,
      htmlFile,
      userId,
      dataDir: root,
      onEditApplied: () => undefined,
      observation,
      observationNodeId: nodeId,
    });
    return { observation, readTools, editTool };
  }

  async function callEdit(
    tool: ReturnType<typeof buildEditHtmlTool>,
    oldText: string,
    newText: string,
  ): Promise<string> {
    const out = await tool.execute(
      { old_string: oldText, new_string: newText },
      { toolCallId: "t1", messages: [] },
    );
    return String(out);
  }

  it("rejects edit before a subagent read, then allows after read, and detects head-only drift", async () => {
    const { readTools, editTool } = makeSubagent();
    const before = await fse.readFile(htmlPath, "utf-8");
    const noRead = await callEdit(editTool, "<p>old</p>", "<p>new</p>");
    assert.ok(noRead.includes("FS_NOT_OBSERVED"), noRead);
    assert.equal(await fse.readFile(htmlPath, "utf-8"), before);

    const read = await readTools.read_html_range.execute(
      { start_line: 1, end_line: 1 },
      { toolCallId: "t2", messages: [] },
    );
    assert.ok(String(read).includes("Lines 1-1"));
    const ok = await callEdit(editTool, "<p>old</p>", "<p>new</p>");
    assert.ok(ok.includes("编辑成功"), ok);
    assert.ok((await fse.readFile(htmlPath, "utf-8")).includes("<p>new</p>"));

    // External writer changes only <head>; the previously observed bytes are stale.
    const current = await fse.readFile(htmlPath, "utf-8");
    await fse.writeFile(htmlPath, current.replace("<title>t</title>", '<title>t</title><meta name="external" content="1">'));
    const stale = await callEdit(editTool, "<p>new</p>", "<p>third</p>");
    assert.ok(stale.includes("FS_STALE_VERSION"), stale);
    assert.ok((await fse.readFile(htmlPath, "utf-8")).includes("<p>new</p>"));

    await readTools.read_html_range.execute(
      { start_line: 1, end_line: 1 },
      { toolCallId: "t3", messages: [] },
    );
    const afterReread = await callEdit(editTool, "<p>new</p>", "<p>third</p>");
    assert.ok(afterReread.includes("编辑成功"), afterReread);
    assert.ok((await fse.readFile(htmlPath, "utf-8")).includes("<p>third</p>"));
  });

  it("isolates observation state between subagent runs", async () => {
    const a = makeSubagent();
    const b = makeSubagent();
    await a.readTools.search_html.execute(
      { query: "old" },
      { toolCallId: "t1", messages: [] },
    );
    const fromB = await callEdit(b.editTool, "<p>old</p>", "<p>from-b</p>");
    assert.ok(fromB.includes("FS_NOT_OBSERVED"), fromB);
    const fromA = await callEdit(a.editTool, "<p>old</p>", "<p>from-a</p>");
    assert.ok(fromA.includes("编辑成功"), fromA);
  });
});
