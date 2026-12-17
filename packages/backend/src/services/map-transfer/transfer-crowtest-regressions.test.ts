import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../_test-utils.js";
import { isMapErrorCode } from "../knowledge-maps/catalog-service.js";
import { resolveDataSpace, resolveLayout } from "../knowledge-maps/paths.js";
import { createOperationPreview, confirmOperationPreview } from "../knowledge-maps/preview-service.js";
import { ensureTransferHandlers, type TransferMode } from "./transfer-service.js";
import {
  createTwoMapsV1,
  FIXTURE_MAP_A,
  FIXTURE_MAP_B,
} from "../../test-cases/_fixtures/multi-map/fixtures.js";

const TEST_DIR = path.join(process.cwd(), "data-test-map-transfer-crowtest");
const USER = "default";
const A = FIXTURE_MAP_A;
const B = FIXTURE_MAP_B;

function layout() {
  return resolveLayout(TEST_DIR);
}

function space() {
  return resolveDataSpace(layout(), USER);
}

function nodeFile(mapId: string, nodeId: string, filename = "node.json"): string {
  return path.join(space().mapDirOf(mapId), "nodes", nodeId, filename);
}

async function addSourceChild(indexInParent: boolean): Promise<void> {
  const parentFile = nodeFile(A, "function");
  const parent = await fse.readJson(parentFile);
  parent.children = indexInParent ? ["linear"] : [];
  await fse.writeJson(parentFile, parent, { spaces: 2 });
  await fse.outputJson(nodeFile(A, "linear"), {
    id: "linear",
    label: "一次函数",
    parent: "function",
    children: [],
    _version: CURRENT_DATA_VERSION,
  });
}

async function addTargetRootNode(nodeId: string, label = nodeId): Promise<void> {
  const mapFile = path.join(space().mapDirOf(B), "map.json");
  const map = await fse.readJson(mapFile);
  map.children.push({ id: nodeId, label, ref: `nodes/${nodeId}/node.json` });
  await fse.writeJson(mapFile, map, { spaces: 2 });
  await fse.outputJson(nodeFile(B, nodeId), {
    id: nodeId,
    label,
    children: [],
    _version: CURRENT_DATA_VERSION,
  });
}

async function addSourceRootNode(nodeId: string, children: string[]): Promise<void> {
  const mapFile = path.join(space().mapDirOf(A), "map.json");
  const map = await fse.readJson(mapFile);
  map.children.push({ id: nodeId, label: nodeId, ref: `nodes/${nodeId}/node.json` });
  await fse.writeJson(mapFile, map, { spaces: 2 });
  await fse.outputJson(nodeFile(A, nodeId), {
    id: nodeId,
    label: nodeId,
    children,
    _version: CURRENT_DATA_VERSION,
  });
}

async function preview(mode: TransferMode, roots: string[]) {
  return createOperationPreview(layout(), USER, {
    type: mode,
    source_map_id: A,
    target_map_id: B,
    parent_id: "root",
    input: { roots },
  });
}

async function confirm(created: Awaited<ReturnType<typeof preview>>) {
  return confirmOperationPreview(layout(), USER, created.operation.operation_id, {
    preview_token: created.preview.preview_token,
  });
}

describe("crowdtest: cross-map data consistency regressions", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await createTwoMapsV1(TEST_DIR, USER);
    await fse.remove(path.join(space().mapDirOf(A), "tasks"));
    await fse.remove(path.join(space().mapDirOf(B), "tasks"));
    ensureTransferHandlers();
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("moves one root with inline-script and relative page links, remapping internal IDs and detaching external refs", async () => {
    await addSourceChild(true);
    await addTargetRootNode("linear", "目标旧一次函数");
    await addTargetRootNode("algebra", "目标旧代数");
    await fse.writeFile(
      nodeFile(A, "function", "intro.html"),
      [
        `<script>fetch("/api/users/${USER}/maps/${A}/pages/linear/linear.html?from=script#topic")</script>`,
        `<a href="../linear/linear.html?from=relative#topic">一次函数</a>`,
        `<a href="/api/users/${USER}/maps/${A}/pages/algebra/algebra.html">外部代数</a>`,
      ].join(""),
    );
    await fse.writeJson(nodeFile(A, "function", "mastery.json"), {
      mastery: "learning",
      _version: 3,
      concepts: [
        {
          concept: "斜率",
          status: "learning",
          note: null,
          last_assessed_at: "2026-01-01T00:00:00.000Z",
          source_exam_node: "linear",
        },
        {
          concept: "代数基础",
          status: "weak",
          note: null,
          last_assessed_at: "2026-01-01T00:00:00.000Z",
          source_exam_node: "algebra",
        },
      ],
    });

    const created = await preview("move", ["function"]);
    const referenceEffect = created.preview.effects.find((effect) => effect.kind === "reference");
    assert.ok(
      referenceEffect?.details.some(
        (detail) => detail.startsWith("mastery: function ") && detail.endsWith("algebra"),
      ),
      "preview should include external mastery source_exam_node references",
    );
    const result = await confirm(created);

    assert.equal(result.status, "completed");
    const html = await fse.readFile(nodeFile(B, "function-n2", "intro.html"), "utf-8");
    const targetLinearUrl = `/api/users/${USER}/maps/${B}/pages/linear-n2/linear.html`;
    assert.ok(html.includes(`${targetLinearUrl}?from=script#topic`), html);
    assert.ok(html.includes(`${targetLinearUrl}?from=relative#topic`), html);
    assert.ok(html.includes("about:blank#kw-outside-reference"), html);
    assert.ok(!html.includes(`/maps/${A}/pages/`), html);

    const mastery = await fse.readJson(nodeFile(B, "function-n2", "mastery.json"));
    assert.equal(mastery.concepts[0].source_exam_node, "linear-n2");
    assert.equal(mastery.concepts[1].source_exam_node, "");
  });

  it("copy resets guidance that contains learner-specific scores and weak concepts", async () => {
    const sourceFile = nodeFile(A, "function");
    const source = await fse.readJson(sourceFile);
    source.guidance = {
      words: [{ text: "再练习", message: "重点复习斜率" }],
      generated_at: "2026-01-01T00:00:00.000Z",
      generated_for: {
        status: "mastered",
        mastery: "学习者 A 的掌握摘要",
        last_topic: "斜率",
        child_count: 1,
        child_status_distribution: { unvisited: 0, need_review: 1, mastered: 0 },
        weak_concepts: ["斜率"],
        latest_score: 42,
        node_type: "page:intro",
      },
    };
    await fse.writeJson(sourceFile, source, { spaces: 2 });

    const result = await confirm(await preview("copy", ["function"]));

    assert.equal(result.status, "completed");
    const copied = await fse.readJson(nodeFile(B, "function-n2"));
    assert.equal(copied.guidance, null);
  });

  it("move undo restores exact source files and root sibling order", async () => {
    await addSourceRootNode("left", []);
    await addSourceRootNode("right", []);
    const sourceMapFile = path.join(space().mapDirOf(A), "map.json");
    const sourceMap = await fse.readJson(sourceMapFile);
    const rootsById = new Map(sourceMap.children.map((child: { id: string }) => [child.id, child] as const));
    sourceMap.children = ["left", "function", "right"].map((id) => rootsById.get(id)!);
    await fse.writeJson(sourceMapFile, sourceMap, { spaces: 2 });

    const originalHtml = '<script>fetch("/api/users/default/maps/map-a/pages/right/intro.html")</script>';
    const originalMastery = JSON.stringify({
      _version: 3,
      mastery: "learning",
      concepts: [{
        concept: "slope",
        status: "learning",
        note: null,
        last_assessed_at: "2026-01-01T00:00:00.000Z",
        source_exam_node: "right",
      }],
    }, null, 2);
    await fse.writeFile(nodeFile(A, "function", "intro.html"), originalHtml);
    await fse.writeFile(nodeFile(A, "function", "mastery.json"), originalMastery);
    const originalNodeJson = await fse.readFile(nodeFile(A, "function"));
    const originalRightJson = await fse.readFile(nodeFile(A, "right"));

    const created = await preview("move", ["right", "function"]);
    assert.equal((await confirm(created)).status, "completed");
    const undo = await createOperationPreview(layout(), USER, {
      type: "move-undo",
      source_map_id: A,
      target_map_id: B,
      parent_id: "root",
      input: { original_operation_id: created.operation.operation_id },
    });
    assert.equal((await confirm(undo)).status, "completed");

    const restoredMap = await fse.readJson(sourceMapFile);
    assert.deepEqual(restoredMap.children.map((child: { id: string }) => child.id), ["left", "function", "right"]);
    assert.deepEqual(await fse.readFile(nodeFile(A, "function")), originalNodeJson);
    assert.deepEqual(await fse.readFile(nodeFile(A, "function", "intro.html")), Buffer.from(originalHtml));
    assert.deepEqual(await fse.readFile(nodeFile(A, "function", "mastery.json")), Buffer.from(originalMastery));
    assert.deepEqual(await fse.readFile(nodeFile(A, "right")), originalRightJson);
  });

  it("rejects confirmation when source page bytes change after preview", async () => {
    const created = await preview("copy", ["function"]);
    await fse.writeFile(nodeFile(A, "function", "intro.html"), "edited after preview");

    const result = await confirm(created);

    assert.equal(result.status, "stale");
    assert.equal(await fse.pathExists(nodeFile(B, "function-n2")), false);
  });

  it("includes a child declared by parent when the parent's children index is missing it", async () => {
    await addSourceChild(false);

    const created = await preview("copy", ["function"]);
    const result = await confirm(created);

    assert.equal(created.preview.objects.some((item) => item.source_id === "linear"), true);
    assert.equal(result.status, "completed");
    const copied = await fse.readJson(nodeFile(B, "function-n2"));
    assert.deepEqual(copied.children, ["linear"]);
    assert.equal(await fse.pathExists(nodeFile(B, "linear")), true);
  });

  it("fails closed when a moved node has multiple parent indexes", async () => {
    await addSourceChild(true);
    await addSourceRootNode("math", ["linear"]);

    await assert.rejects(
      () => preview("move", ["linear"]),
      (error: unknown) => isMapErrorCode(error, "INVALID_REQUEST"),
    );
  });
});