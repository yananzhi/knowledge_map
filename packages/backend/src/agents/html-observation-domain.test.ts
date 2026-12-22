import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "../services/map-service.js";
import { createAgentTools } from "./tools.js";
import { HtmlObservationGate, HtmlObservationStore, makeObservationKey } from "./html-observation.js";

const prevMode = process.env.KW_CONCURRENCY_MODE;

function makeTools(dataRoot: string, store: HtmlObservationStore) {
  return createAgentTools(
    "user1",
    dataRoot,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      batchJobDeps: { userId: "user1", dataDir: dataRoot, llmConfig: {} },
      toolGroups: ["html-authoring"],
      withActivateSkillTool: false,
    },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    store,
  );
}

async function seedPage(dataRoot: string, nodeId: string, body: string): Promise<{ htmlPath: string; fullHtml: string }> {
  const tools = makeTools(dataRoot, new HtmlObservationStore());
  await tools.create_node.execute!({ node_id: nodeId, node_label: nodeId, parent_id: "math" });
  const nodeDir = path.join(dataRoot, "user1", "nodes", nodeId);
  const fullHtml = `<html><head><title>${nodeId}</title></head><body>${body}</body></html>`;
  const htmlPath = path.join(nodeDir, `${nodeId}.html`);
  await fse.writeFile(htmlPath, fullHtml);
  const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
  nodeJson.html_files = [`${nodeId}.html`];
  await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });
  return { htmlPath, fullHtml };
}

describe("domain-mode HTML observation tokens (T15 core)", () => {
  let root: string;
  const USER = "user1";

  beforeEach(async () => {
    process.env.KW_CONCURRENCY_MODE = "domain";
    root = await fse.mkdtemp(path.join(os.tmpdir(), "kw-html-obs-domain-"));
    const svc = new MapService(root);
    await svc.initUser(USER, [{ id: "math", label: "数学" }]);
  });

  afterEach(async () => {
    if (prevMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
    else process.env.KW_CONCURRENCY_MODE = prevMode;
    await removeDirWithRetry(root);
  });

  it("does not borrow observations from another turn or the process-wide store", async () => {
    const { htmlPath, fullHtml } = await seedPage(root, "math-a", "<p>旧段落</p>");
    const storeA = new HtmlObservationStore();
    const toolsA = makeTools(root, storeA);
    const searched = await toolsA.search_html.execute!({ node_id: "math-a", query: "旧段落" });
    assert.equal(searched.success, true, searched.display);

    // Pollute the process-level fallback with the exact current file bytes.
    const stat = await fse.stat(htmlPath);
    HtmlObservationGate.processStore.observe(
      makeObservationKey(USER, "math-a", "math-a.html"),
      fullHtml,
      { mtimeMs: stat.mtimeMs, size: stat.size },
    );

    // A fresh turn (new store) must still be rejected with NOT_OBSERVED.
    const toolsB = makeTools(root, new HtmlObservationStore());
    const rejected = await toolsB.edit_html.execute!({
      node_id: "math-a",
      old_string: "<p>旧段落</p>",
      new_string: "<p>新段落</p>",
    });
    assert.equal(rejected.success, false);
    assert.ok((rejected.display ?? "").includes("FS_NOT_OBSERVED"), rejected.display);
    assert.ok((await fse.readFile(htmlPath, "utf-8")).includes("<p>旧段落</p>"));

    // The original turn store can still edit.
    const allowed = await toolsA.edit_html.execute!({
      node_id: "math-a",
      old_string: "<p>旧段落</p>",
      new_string: "<p>新段落</p>",
    });
    assert.equal(allowed.success, true, allowed.display);
  });

  it("detects a head-only modification made between read and edit", async () => {
    const { htmlPath, fullHtml } = await seedPage(root, "math-b", "<p>同一段落</p>");
    const tools = makeTools(root, new HtmlObservationStore());
    assert.equal((await tools.search_html.execute!({ node_id: "math-b", query: "同一段落" })).success, true);

    // Body is byte-identical; only the head changes (external writer).
    const headChanged = fullHtml.replace(
      `<title>math-b</title>`,
      `<title>math-b</title><meta name="external" content="1">`,
    );
    assert.notEqual(headChanged, fullHtml);
    assert.ok(headChanged.includes("<p>同一段落</p>"));
    await fse.writeFile(htmlPath, headChanged);

    const rejected = await tools.edit_html.execute!({
      node_id: "math-b",
      old_string: "<p>同一段落</p>",
      new_string: "<p>新内容</p>",
    });
    assert.equal(rejected.success, false);
    assert.ok((rejected.display ?? "").includes("FS_STALE_VERSION"), rejected.display);
    assert.ok((await fse.readFile(htmlPath, "utf-8")).includes("<title>math-b</title><meta"));
  });
});
