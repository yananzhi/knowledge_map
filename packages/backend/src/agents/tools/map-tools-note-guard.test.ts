import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createAgentTools } from "../tools.js";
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
