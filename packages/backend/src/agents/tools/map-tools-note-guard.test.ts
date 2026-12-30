import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import fse from "fs-extra";
import { createAgentTools } from "../tools.js";
import { guardForTool } from "../guard.js";
import { MapService } from "../../services/map-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { pinCompatConcurrencyMode } from "../../_test-compat-mode.js";

pinCompatConcurrencyMode();

const TEST_DIR = path.join(process.cwd(), `data-test-note-agent-guard-${process.pid}`);
const USER = "note-guard-user";
const NOTE_UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";

function makeTools() {
  return createAgentTools(
    USER,
    TEST_DIR,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined,
    undefined,
    undefined,
    {
      batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} },
      toolGroups: ["html-authoring"],
      withActivateSkillTool: false,
    },
  );
}

void describe("Agent tools cannot replace Markdown note nodes with HTML", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await new MapService(TEST_DIR).initUser(USER, [{ id: "math", label: "Math" }]);
    await new MapService(TEST_DIR).addNoteNode(USER, "math", {
      id: "area-notes",
      label: "Area notes",
      node_type: "page:note",
      note_uid: NOTE_UID,
    });
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  void it("rejects HTML writes and generic type changes without mutating the note", async () => {
    const tools = makeTools();
    const service = new MapService(TEST_DIR);
    const before = await fse.readJson(path.join(TEST_DIR, USER, "nodes", "area-notes", "node.json"));

    const htmlResult = await tools.update_node.execute!({
      node_id: "area-notes",
      html: "<h1>replacement</h1>",
    });
    assert.equal(htmlResult.success, false);
    assert.match(htmlResult.display ?? "", /Markdown note/);

    const typeResult = await tools.update_node.execute!({
      node_id: "area-notes",
      node_type: "page:other",
    });
    assert.equal(typeResult.success, false);
    assert.match(typeResult.display ?? "", /note node type/);

    assert.deepEqual(
      await fse.readJson(path.join(TEST_DIR, USER, "nodes", "area-notes", "node.json")),
      before,
    );
    const note = await service.readNode(USER, "area-notes");
    assert.equal(note.node_type, "page:note");
    assert.equal(note.note_uid, NOTE_UID);
  });
});

void describe("Agent can create an HTML page under a Markdown note node", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await new MapService(TEST_DIR).initUser(USER, [{ id: "math", label: "Math" }]);
    await new MapService(TEST_DIR).addNoteNode(USER, "math", {
      id: "note-relativity-notes",
      label: "狭义相对论",
      node_type: "page:note",
      note_uid: randomUUID(),
    });
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  void it("guard allows create_node under note and the tool persists the page", async () => {
    const args = {
      node_id: "sr-michelson-morley-experiment",
      node_label: "迈克耳孙—莫雷实验：假设、预测与零结果",
      parent_id: "note-relativity-notes",
      node_type: "page:intro",
      html: "<h1>迈克耳孙—莫雷实验</h1><p>著名的零结果实验。</p>",
    };

    const guardResult = await guardForTool("create_node", args, {
      userId: USER,
      traceId: "t-note-child",
      sessionToolCalls: [],
      selectedNodeId: "note-relativity-notes",
    });
    assert.equal(guardResult.allowed, true, guardResult.reason);

    const tools = makeTools();
    const result = await tools.create_node.execute!(args);
    assert.equal(result.success, true, result.display);

    const service = new MapService(TEST_DIR);
    const created = await service.readNode(USER, "sr-michelson-morley-experiment");
    assert.equal(created.parent, "note-relativity-notes");
    assert.equal(created.node_type, "page:intro");
    const parent = await service.readNode(USER, "note-relativity-notes");
    assert.ok(parent.children.includes("sr-michelson-morley-experiment"));
    assert.ok(await fse.pathExists(path.join(
      TEST_DIR, USER, "nodes", "sr-michelson-morley-experiment",
      "sr-michelson-morley-experiment.html",
    )));
  });
});
