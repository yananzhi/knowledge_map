import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";

const USER = "matrix";
const TEST_DIR = path.join(process.cwd(), "data-test-node-type-operation-matrix");

const TYPES = [
  { nodeType: "knowledge", slug: "knowledge" },
  { nodeType: "page:note", slug: "note" },
  { nodeType: "page:quiz", slug: "quiz" },
  { nodeType: "page:exercise", slug: "exercise" },
] as const;

type MatrixType = (typeof TYPES)[number]["nodeType"];

async function createTypedNode(
  service: MapService,
  parentId: string,
  id: string,
  nodeType: MatrixType,
): Promise<void> {
  if (nodeType === "page:note") {
    await service.addNoteNode(USER, parentId, {
      id,
      label: id,
      node_type: "page:note",
      note_uid: randomUUID(),
    });
    await fse.writeFile(
      path.join(TEST_DIR, USER, "nodes", id, "note.md"),
      `# ${id}\n`,
      "utf8",
    );
    return;
  }

  const hasQuestionPage = nodeType === "page:quiz" || nodeType === "page:exercise";
  const htmlFile = `${id}.html`;
  await service.addNode(USER, parentId, {
    id,
    label: id,
    node_type: nodeType,
    ...(hasQuestionPage ? { html_files: [htmlFile], primary_html_file: htmlFile } : {}),
  });
  if (hasQuestionPage) {
    await fse.writeFile(
      path.join(TEST_DIR, USER, "nodes", id, htmlFile),
      "<html><body>question page</body></html>",
      "utf8",
    );
  }
}

async function assertChildOf(
  service: MapService,
  childId: string,
  parentId: string,
  expectedType: MatrixType,
): Promise<void> {
  const child = await service.readNode(USER, childId);
  assert.equal(child.node_type, expectedType);
  assert.equal(child.parent, parentId);
  const parent = await service.readNode(USER, parentId);
  assert.ok(parent.children.includes(childId), `${parentId}.children should include ${childId}`);
}

describe("node_type × operation matrix", () => {
  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
    await service.initUser(USER, []);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("新建子节点：4 种父类型 × 4 种子节点类型全部允许", async () => {
    const failures: string[] = [];
    for (const parent of TYPES) {
      const parentId = `add-parent-${parent.slug}`;
      await createTypedNode(service, "root", parentId, parent.nodeType);

      for (const child of TYPES) {
        const childId = `add-child-${child.slug}-under-${parent.slug}`;
        try {
          await createTypedNode(service, parentId, childId, child.nodeType);
          await assertChildOf(service, childId, parentId, child.nodeType);
        } catch (err) {
          failures.push(`${parent.nodeType} <- ${child.nodeType}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    assert.deepEqual(failures, [], failures.join("\n"));
  });

  it("复制：4 种源类型 × 4 种目标父类型全部允许", async () => {
    const failures: string[] = [];
    for (const target of TYPES) {
      const targetId = `clone-parent-${target.slug}`;
      await createTypedNode(service, "root", targetId, target.nodeType);
    }
    for (const source of TYPES) {
      const sourceId = `clone-source-${source.slug}`;
      await createTypedNode(service, "root", sourceId, source.nodeType);
    }

    for (const source of TYPES) {
      const sourceId = `clone-source-${source.slug}`;
      for (const target of TYPES) {
        const targetId = `clone-parent-${target.slug}`;
        try {
          const result = await service.cloneSubtree(USER, sourceId, targetId);
          const clonedId = result.idMap[sourceId];
          assert.ok(clonedId, `clone should map ${sourceId} to a new id`);
          await assertChildOf(service, clonedId, targetId, source.nodeType);
          if (source.nodeType === "page:note") {
            const original = await service.readNode(USER, sourceId);
            const cloned = await service.readNode(USER, clonedId);
            assert.ok(cloned.note_uid, "cloned note should have a new note_uid");
            assert.notEqual(cloned.note_uid, original.note_uid);
          }
        } catch (err) {
          failures.push(`${target.nodeType} <- clone ${source.nodeType}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    assert.deepEqual(failures, [], failures.join("\n"));
  });

  it("移动：4 种源类型 × 4 种目标父类型全部允许", async () => {
    const failures: string[] = [];
    for (const target of TYPES) {
      const targetId = `move-parent-${target.slug}`;
      await createTypedNode(service, "root", targetId, target.nodeType);
    }

    for (const source of TYPES) {
      for (const target of TYPES) {
        const sourceId = `move-source-${source.slug}-under-${target.slug}`;
        const targetId = `move-parent-${target.slug}`;
        try {
          await createTypedNode(service, "root", sourceId, source.nodeType);
          await service.moveNode(USER, sourceId, targetId);
          await assertChildOf(service, sourceId, targetId, source.nodeType);
        } catch (err) {
          failures.push(`${target.nodeType} <- move ${source.nodeType}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    assert.deepEqual(failures, [], failures.join("\n"));
  });
});
