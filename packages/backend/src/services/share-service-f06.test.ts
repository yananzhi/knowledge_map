import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import AdmZip from "adm-zip";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import { ShareService } from "./share-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-share-f06");
const USER = "default";

function service(): ShareService {
  return new ShareService(new MapService(TEST_DIR));
}

async function seedMap(): Promise<void> {
  const userDir = path.join(TEST_DIR, USER);
  await fse.outputJson(path.join(userDir, "map.json"), {
    id: "root",
    label: "数学",
    _version: CURRENT_DATA_VERSION,
    _migration_failed: false,
    children: [{ id: "a", label: "A", ref: "nodes/a/node.json" }],
  });
  await fse.outputJson(path.join(userDir, "nodes/a/node.json"), {
    id: "a",
    label: "A",
    children: ["b"],
    relations: ["outside"],
    html_files: ["intro.html"],
    _version: CURRENT_DATA_VERSION,
  });
  await fse.outputFile(
    path.join(userDir, "nodes/a/intro.html"),
    `<h1>A</h1><a href="/api/pages/${USER}/outside2/">out</a>`,
  );
  await fse.outputJson(path.join(userDir, "nodes/a/wrongbook.json"), {
    _version: 1,
    parent_node_id: "a",
    entries: [
      {
        entry_id: "e1",
        concept_category: "代数",
        concept: "一次函数",
        wrong_records: [],
        wrong_count: 1,
        first_wrong_at: "2026-01-01T00:00:00.000Z",
        last_wrong_at: "2026-01-01T00:00:00.000Z",
        last_reviewed_at: null,
        status: "active",
        source_exam_nodes: ["a"],
      },
    ],
  });
  await fse.outputJson(path.join(userDir, "nodes/a/quiz-evaluation.json"), {
    _version: 1,
    parent_node_id: "a",
    html_file: "intro.html",
    evaluation: {
      score: 60,
      correct_ratio: "3/5",
      summary: "s",
      question_results: [],
      weak_points: [],
      strong_points: [],
    },
    submitted_answers: {},
    taken_at: "2026-01-01T00:00:00.000Z",
    attempt_count: 1,
  });
  await fse.outputJson(path.join(userDir, "nodes/b/node.json"), {
    id: "b",
    label: "B",
    parent: "a",
    children: [],
    _version: CURRENT_DATA_VERSION,
  });
}

function zipNames(buffer: Buffer): string[] {
  return new AdmZip(buffer)
    .getEntries()
    .filter((entry) => !entry.isDirectory)
    .map((entry) => entry.entryName)
    .sort();
}

function oldPackage(options: { withPlan?: boolean } = {}): Buffer {
  const zip = new AdmZip();
  const manifest = {
    format_version: 2,
    data_version: CURRENT_DATA_VERSION,
    root_id: options.withPlan ? "plan:p1" : "a",
    kind: options.withPlan ? "plan-with-pages" : "subtree",
    ...(options.withPlan
      ? { plan_id: "p1", page_ids: ["a"] }
      : {}),
    exported_at: "2026-01-01T00:00:00.000Z",
    link_mode: "keep",
  };
  zip.addFile("manifest.json", Buffer.from(JSON.stringify(manifest)));
  if (options.withPlan) {
    zip.addFile(
      "plan.json",
      Buffer.from(
        JSON.stringify({
          _version: 1,
          id: "p1",
          goal: "函数",
          goal_concept: "函数",
          status: "active",
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
          prerequisites: [],
          concepts: [
            {
              id: "c1",
              concept: "A",
              node_id: "a",
              tasks: [],
            },
          ],
          applications: [],
          extensions: [],
        }),
      ),
    );
  }
  zip.addFile(
    "nodes/a/node.json",
    Buffer.from(
      JSON.stringify({
        id: "a",
        label: "A",
        children: ["b"],
        relations: ["outside"],
        html_files: ["intro.html"],
        _version: CURRENT_DATA_VERSION,
      }),
    ),
  );
  zip.addFile(
    "nodes/a/intro.html",
    Buffer.from(`<a href="/api/pages/${USER}/outside2/">out</a>`),
  );
  zip.addFile(
    "nodes/a/wrongbook.json",
    Buffer.from(
      JSON.stringify({
        _version: 1,
        parent_node_id: "a",
        entries: [{ entry_id: "e1", source_exam_nodes: ["a"] }],
      }),
    ),
  );
  zip.addFile(
    "nodes/a/quiz-evaluation.json",
    Buffer.from(JSON.stringify({ _version: 1, parent_node_id: "a" })),
  );
  zip.addFile(
    "nodes/b/node.json",
    Buffer.from(
      JSON.stringify({
        id: "b",
        label: "B",
        parent: "a",
        children: [],
        _version: CURRENT_DATA_VERSION,
      }),
    ),
  );
  return zip.toBuffer();
}

describe("F06 share-service 导出过滤与旧包忽略", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await seedMap();
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("导出子树不包含 wrongbook / quiz-evaluation 个人记录", async () => {
    const buffer = await service().exportSubtree(USER, "a");
    const names = zipNames(buffer);
    assert.equal(names.includes("nodes/a/wrongbook.json"), false);
    assert.equal(names.includes("nodes/a/quiz-evaluation.json"), false);
    assert.equal(names.includes("nodes/a/node.json"), true);
    assert.equal(names.includes("nodes/a/intro.html"), true);
    assert.equal(names.includes("nodes/b/node.json"), true);
  });

  it("导出整图同样过滤个人记录", async () => {
    const buffer = await service().exportFullMap(USER);
    const names = zipNames(buffer);
    assert.equal(names.some((name) => name.endsWith("wrongbook.json")), false);
    assert.equal(names.some((name) => name.endsWith("quiz-evaluation.json")), false);
  });

  it("旧包预览报告忽略的个人记录文件数与条目数", async () => {
    const preview = await service().previewImport(USER, oldPackage());
    assert.equal(preview.ignored_personal_files, 2);
    assert.equal(preview.ignored_personal_entries, 2);
  });

  it("旧包导入不落个人记录文件", async () => {
    const result = await service().forkSubtree(USER, oldPackage(), "root");
    const newNodeId = result.id_map.a;
    assert.ok(newNodeId);
    const nodeDir = path.join(TEST_DIR, USER, "nodes", newNodeId as string);
    const files = await fse.readdir(nodeDir);
    assert.equal(files.includes("wrongbook.json"), false);
    assert.equal(files.includes("quiz-evaluation.json"), false);
    assert.equal(files.includes("node.json"), true);
  });

  it("旧计划含页面包导入不落个人记录", async () => {
    const result = await service().importPlanPackage(USER, oldPackage({ withPlan: true }), "root");
    assert.ok(result.container_id);
    const containerDir = path.join(TEST_DIR, USER, "nodes", result.container_id as string);
    const files = await fse.readdir(containerDir);
    assert.equal(files.includes("wrongbook.json"), false);
    assert.equal(files.includes("quiz-evaluation.json"), false);
  });

  it("子树根的源父节点不算包外引用（导入时会改挂目标父节点）", async () => {
    const zip = new AdmZip();
    zip.addFile(
      "manifest.json",
      Buffer.from(
        JSON.stringify({
          format_version: 2,
          data_version: CURRENT_DATA_VERSION,
          root_id: "a",
          kind: "subtree",
          exported_at: "2026-01-01T00:00:00.000Z",
          link_mode: "keep",
        }),
      ),
    );
    zip.addFile(
      "nodes/a/node.json",
      Buffer.from(
        JSON.stringify({
          id: "a",
          label: "A",
          parent: "math",
          children: [],
          _version: CURRENT_DATA_VERSION,
        }),
      ),
    );
    const preview = await service().previewImport(USER, zip.toBuffer());
    assert.deepEqual(preview.external_refs, []);
  });

  it("预览报告包外引用（relations + HTML），去重且不含包内节点", async () => {
    const preview = await service().previewImport(USER, oldPackage());
    assert.deepEqual([...(preview.external_refs ?? [])].sort(), ["outside", "outside2"]);
  });
});
