/**
 * V1 交叉功能测试：旧 data_version ZIP 导入 + 与现有 ID 冲突同时发生
 *
 * 守护不变式：
 * - INV-1（ID 格式）：所有落盘节点 ID 匹配 /^[a-z]+(-[a-z]+)*$/
 * - INV-7（导入版本兼容）：旧 format_version / data_version 的 ZIP 导入后，
 *   结构与字段等价于当前版本原生创建
 *
 * 风险：迁移与冲突解决顺序错误。正确顺序是先迁移旧数据到当前版本，
 * 再在当前版本语义下解决 ID 冲突（见 share-service.ts parsePackage line 204-217
 * 迁移先于 forkSubtree line 280 resolveConflicts）。
 *
 * v1 node.json 形态依据（反推自 data-migrators.ts + map.ts KnowledgeNodeV1Schema）：
 * - V1 schema (map.ts:85-98) 必填 id/label，status 接受 "learning"，
 *   可选 pages 字段（V2 删除），无 guidance 字段（V7 新增，默认 null）
 * - V1→V2 迁移 (data-migrators.ts:33-42)：learning→unvisited，删除 pages
 * - V2→V7 全是 no-op，最后 stamp _version=7
 * - 构造的 v1 node 带 status:"learning" + pages 字段，迁移后应变为
 *   status:"unvisited" + 无 pages + guidance:null + _version:7
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import { Writable } from "node:stream";
import archiver from "archiver";
import { MapService } from "./map-service.js";
import { ShareService } from "./share-service.js";
import { CURRENT_FORMAT_VERSION } from "./share-migrators.js";
import {
  CURRENT_DATA_VERSION,
  type ShareZipManifest,
  type KnowledgeNode,
} from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-cross-func-v1");

const NODE_ID_RE = /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/;

const subjects = [
  { id: "math", label: "数学" },
  { id: "chinese", label: "语文" },
];

describe("V1: 旧 data_version ZIP 导入 + ID 冲突", () => {
  let mapService: MapService;
  let shareService: ShareService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    shareService = new ShareService(mapService);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  // --- 场景 1：旧 data_version (v1) ZIP + ID 冲突，迁移与冲突解决都正确 ---

  it("场景1: v1 ZIP 与现有 math 冲突时，迁移先于冲突解决，落盘节点为 v7 形态", async () => {
    await mapService.initUser("user1", subjects);

    // 构造 v1 形态 node.json：status="learning"（V2 映射为 unvisited）+ pages（V2 删除）
    const v1Node = {
      id: "math",
      label: "导入的数学",
      status: "learning",
      children: [],
      relations: [],
      tags: ["imported"],
      level: "general" as const,
      node_type: "knowledge" as const,
      html_files: [],
      pages: [{ file: "old.html", title: "Old Page" }],
      _version: 1,
    };

    const zipBuffer = await buildZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION,
        data_version: 1,
        root_id: "math",
        exported_at: "2025-01-01T00:00:00Z",
      },
      files: {
        "nodes/math/node.json": JSON.stringify(v1Node, null, 2),
      },
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root");

    // 冲突解决：math 已存在 → 生成 math-n2（n 前缀后缀）
    const newId = result.id_map["math"];
    assert.notEqual(newId, "math", "冲突应导致 ID 重映射");
    assert.equal(newId, "math-n2", `期望 math-n2，实际 ${newId}`);
    assert.ok(NODE_ID_RE.test(newId), `新 ID "${newId}" 必须匹配 NODE_ID_RE`);

    // 落盘节点应为 v7 形态
    const fullMap = await mapService.readFullMap("user1");
    const importedNode = fullMap.nodes[newId] as KnowledgeNode;
    assert.ok(importedNode, "导入节点应存在");

    // 迁移成功：_version === 7
    assert.equal(importedNode._version, CURRENT_DATA_VERSION, "_version 应为 7");

    // V1 "learning" → V2 "unvisited"
    assert.equal(importedNode.status, "unvisited", "V1 learning 应迁移为 unvisited");
    // forkSubtree 也会把 status 重置为 unvisited，这里两者一致

    // V1 pages 字段应被删除
    assert.equal("pages" in importedNode, false, "V1 pages 字段应被迁移删除");

    // V7 新增的 guidance 字段应存在（默认 null）
    assert.equal(importedNode.guidance, null, "guidance 应为 null（V7 默认值）");

    // 其他字段保留
    assert.equal(importedNode.label, "导入的数学");
    assert.deepEqual(importedNode.tags, ["imported"]);

    // 原 math 节点未被破坏
    assert.ok(fullMap.nodes["math"], "原 math 节点应仍存在");
    assert.equal(fullMap.nodes["math"].label, "数学");
  });

  // --- 场景 2：迁移后字段等价于原生创建 ---

  it("场景2: v1 ZIP 迁移后的节点字段（除 id/parent 外）等价于原生 v7 创建", async () => {
    await mapService.initUser("user1", subjects);

    // 原生创建一个 v7 节点（用 addNode，写盘的是 v7 形态）
    await mapService.addNode("user1", "chinese", {
      id: "native-node", label: "原生节点", parent: "chinese", children: [],
      status: "unvisited", relations: [], tags: ["shared-tag"], html_files: [],
      node_type: "knowledge", level: "general",
    });

    // 构造 v1 ZIP：同样的 label/tags/level，但 status="learning"（迁移后变 unvisited）
    const v1Node = {
      id: "imported-node",
      label: "原生节点",
      status: "learning",
      children: [],
      relations: [],
      tags: ["shared-tag"],
      level: "general" as const,
      node_type: "knowledge" as const,
      html_files: [],
      pages: [],
      _version: 1,
    };

    const zipBuffer = await buildZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION,
        data_version: 1,
        root_id: "imported-node",
        exported_at: "2025-01-01T00:00:00Z",
      },
      files: {
        "nodes/imported-node/node.json": JSON.stringify(v1Node, null, 2),
      },
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "math");
    const importedId = result.id_map["imported-node"];

    const fullMap = await mapService.readFullMap("user1");
    const native = fullMap.nodes["native-node"] as KnowledgeNode;
    const imported = fullMap.nodes[importedId] as KnowledgeNode;

    // 关键字段等价（除 id/parent 外）
    assert.equal(imported.label, native.label, "label 应一致");
    assert.equal(imported.status, native.status, "status 应一致（迁移后都是 unvisited）");
    assert.equal(imported.level, native.level, "level 应一致");
    assert.deepEqual(imported.tags, native.tags, "tags 应一致");
    assert.deepEqual(imported.children, native.children, "children 应一致（都为空）");
    assert.deepEqual(imported.relations, native.relations, "relations 应一致");
    assert.equal(imported.node_type, native.node_type, "node_type 应一致");
    assert.deepEqual(imported.html_files, native.html_files, "html_files 应一致");
    assert.equal(imported.guidance, native.guidance, "guidance 应一致（都是 null）");
    assert.equal(imported._version, native._version, "_version 应一致（都是 7）");

    // pages 字段都不存在
    assert.equal("pages" in imported, false, "导入节点不应有 pages");
    assert.equal("pages" in native, false, "原生节点不应有 pages");
  });

  // --- 场景 3：future data_version 被拒绝 ---

  it("场景3: data_version=8 (未来版本) 的 ZIP 被 forkSubtree 拒绝", async () => {
    await mapService.initUser("user1", subjects);

    const v8Node = mkV7Node("future-node", "未来节点", {});

    const zipBuffer = await buildZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION,
        data_version: CURRENT_DATA_VERSION + 1,
        root_id: "future-node",
        exported_at: "2025-01-01T00:00:00Z",
      },
      files: {
        "nodes/future-node/node.json": JSON.stringify(v8Node, null, 2),
      },
    });

    await assert.rejects(
      () => shareService.forkSubtree("user1", zipBuffer, "root"),
      (err: unknown) => {
        assert.ok(err instanceof Error, "应抛 Error");
        // 版本门统一：upgradeManifest 层英文原文拒绝（中文只在路由 classifier 统一转）
        assert.ok(
          err.message.includes(`${CURRENT_DATA_VERSION + 1}`) &&
            /upgrade required/.test(err.message),
          `错误应提及未来版本号与升级：${err.message}`,
        );
        return true;
      },
    );

    // 确认未写入任何节点
    const fullMap = await mapService.readFullMap("user1");
    assert.equal(fullMap.nodes["future-node"], undefined, "未来版本节点不应被写入");
  });

  // --- 场景 4：旧版本 + 多节点子树 + 部分节点 ID 冲突 ---

  it("场景4: v1 多节点子树，math 冲突→math-n2，子节点 math-fraction 保持原 ID 但 parent 重映射", async () => {
    await mapService.initUser("user1", subjects);

    // v1 父节点：math（将与现有 math 冲突）
    const v1Parent = {
      id: "math",
      label: "导入数学",
      status: "learning",
      children: ["math-fraction"],
      relations: [],
      tags: [],
      level: "general" as const,
      node_type: "knowledge" as const,
      html_files: [],
      pages: [{ file: "old.html", title: "Old" }],
      _version: 1,
    };

    // v1 子节点：math-fraction（不冲突，是 math 的子节点）
    const v1Child = {
      id: "math-fraction",
      label: "分数",
      parent: "math",
      status: "learning",
      children: [],
      relations: [],
      tags: [],
      level: "general" as const,
      node_type: "knowledge" as const,
      html_files: [],
      pages: [],
      _version: 1,
    };

    const zipBuffer = await buildZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION,
        data_version: 1,
        root_id: "math",
        exported_at: "2025-01-01T00:00:00Z",
      },
      files: {
        "nodes/math/node.json": JSON.stringify(v1Parent, null, 2),
        "nodes/math-fraction/node.json": JSON.stringify(v1Child, null, 2),
      },
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root");

    // math 冲突 → math-n2；math-fraction 不冲突 → 保持原 ID
    const newParentId = result.id_map["math"];
    const newChildId = result.id_map["math-fraction"];
    assert.equal(newParentId, "math-n2", `父节点应映射为 math-n2，实际 ${newParentId}`);
    assert.equal(newChildId, "math-fraction", `子节点应保持 math-fraction，实际 ${newChildId}`);

    // 两个 ID 都合法
    assert.ok(NODE_ID_RE.test(newParentId), `父 ID "${newParentId}" 必须合法`);
    assert.ok(NODE_ID_RE.test(newChildId), `子 ID "${newChildId}" 必须合法`);

    const fullMap = await mapService.readFullMap("user1");
    const importedParent = fullMap.nodes[newParentId] as KnowledgeNode;
    const importedChild = fullMap.nodes[newChildId] as KnowledgeNode;

    // 两个节点都 _version=7
    assert.equal(importedParent._version, CURRENT_DATA_VERSION, "父节点 _version 应为 7");
    assert.equal(importedChild._version, CURRENT_DATA_VERSION, "子节点 _version 应为 7");

    // 父子关系正确：parent.children 包含 child
    assert.ok(
      importedParent.children.includes(newChildId),
      `父节点 children 应包含 ${newChildId}，实际 ${JSON.stringify(importedParent.children)}`,
    );

    // 子节点 parent 重映射到 math-n2（不是原 math）
    assert.equal(
      importedChild.parent, newParentId,
      `子节点 parent 应重映射为 ${newParentId}，实际 ${importedChild.parent}`,
    );

    // 迁移：两个节点 status 都从 learning 迁移为 unvisited
    assert.equal(importedParent.status, "unvisited", "父节点 status 应迁移为 unvisited");
    assert.equal(importedChild.status, "unvisited", "子节点 status 应迁移为 unvisited");

    // pages 字段都删除
    assert.equal("pages" in importedParent, false, "父节点不应有 pages");
    assert.equal("pages" in importedChild, false, "子节点不应有 pages");

    // 原 math 节点未被破坏
    assert.ok(fullMap.nodes["math"], "原 math 节点应仍存在");
    assert.equal(fullMap.nodes["math"].label, "数学");

    // math-n2 应挂到 root（map.children）
    const map = await mapService.readMap("user1");
    assert.ok(
      map.children.some((c) => c.id === newParentId),
      `math-n2 应在 map.children 中`,
    );
  });

  // --- 边界场景：v1 ZIP + id_prefix 同时使用 ---

  it("边界: v1 ZIP + id_prefix 同时使用，迁移与前缀拼接都正确", async () => {
    await mapService.initUser("user1", subjects);

    const v1Node = {
      id: "math",
      label: "带前缀导入",
      status: "learning",
      children: [],
      relations: [],
      tags: [],
      level: "general" as const,
      node_type: "knowledge" as const,
      html_files: [],
      pages: [],
      _version: 1,
    };

    const zipBuffer = await buildZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION,
        data_version: 1,
        root_id: "math",
        exported_at: "2025-01-01T00:00:00Z",
      },
      files: {
        "nodes/math/node.json": JSON.stringify(v1Node, null, 2),
      },
    });

    // id_prefix="shared-" → math 变 shared-math，与现有 math 不冲突
    const result = await shareService.forkSubtree("user1", zipBuffer, "root", {
      id_prefix: "shared-",
    });

    const newId = result.id_map["math"];
    assert.equal(newId, "shared-math", `期望 shared-math，实际 ${newId}`);
    assert.ok(NODE_ID_RE.test(newId), `前缀拼接 ID "${newId}" 必须合法`);

    const fullMap = await mapService.readFullMap("user1");
    const imported = fullMap.nodes[newId] as KnowledgeNode;
    assert.equal(imported._version, CURRENT_DATA_VERSION, "_version 应为 7");
    assert.equal(imported.status, "unvisited", "learning 应迁移为 unvisited");
    assert.equal("pages" in imported, false, "pages 应被删除");
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface BuildZipSpec {
  manifest: ShareZipManifest;
  files: Record<string, string>;
}

/** 手工构造 ZIP Buffer（照搬 share-service.ts packZip 模式） */
async function buildZip(spec: BuildZipSpec): Promise<Buffer> {
  const archive = archiver("zip", { zlib: { level: 6 } });
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) {
      chunks.push(chunk);
      cb();
    },
  });
  archive.pipe(sink);

  archive.append(JSON.stringify(spec.manifest, null, 2), { name: "manifest.json" });
  for (const [name, content] of Object.entries(spec.files)) {
    archive.append(content, { name });
  }

  await archive.finalize();
  await new Promise<void>((resolve) => {
    if (sink.writableEnded) resolve();
    else sink.on("finish", () => resolve());
  });
  return Buffer.concat(chunks);
}

type V7NodeOverrides = Partial<{
  parent: string | undefined;
  children: string[];
  status: "unvisited" | "mastered" | "need_review";
  relations: string[];
  tags: string[];
  html_files: string[];
  node_type: string;
  level: string;
}>;

/** 构造一个 v7 形态 node（用于 future-version 场景，需能通过 V7 schema 校验） */
function mkV7Node(id: string, label: string, overrides: V7NodeOverrides) {
  return {
    id,
    label,
    parent: overrides.parent,
    children: overrides.children ?? [],
    status: overrides.status ?? "unvisited",
    relations: overrides.relations ?? [],
    tags: overrides.tags ?? [],
    html_files: overrides.html_files ?? [],
    node_type: (overrides.node_type as "knowledge") ?? "knowledge",
    level: (overrides.level as "general") ?? "general",
    guidance: null,
    _version: CURRENT_DATA_VERSION,
  };
}
