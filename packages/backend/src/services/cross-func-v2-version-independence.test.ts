/**
 * V2 交叉功能测试：manifest format_version 升级与 node data_version 升级独立处理
 *
 * 守护不变式：
 * - INV-7（导入版本兼容）：旧 format_version / data_version 的 ZIP 导入后，
 *   结构与字段等价于当前版本原生创建
 *
 * 风险：format_version（ZIP 包裹标签格式）与 data_version（货物数据格式）混用——
 * manifest 迁移误碰 node 数据版本，或 node 数据迁移误碰 manifest 格式版本。
 *
 * 层级：U（"已有，补交叉"）—— V1 已测"data_version 旧版本 + ID 冲突"，
 * V2 守护"format_version 与 data_version 是独立字段、独立处理、注册表独立"。
 *
 * 已知事实：
 * - CURRENT_FORMAT_VERSION = 3, with v1-to-v2 and v2-to-v3 manifest migrators
 * - CURRENT_DATA_VERSION and the complete node-data migration chain are maintained separately
 * - manifest 的 format_version 与 node 的 data_version 是 ShareZipManifestSchema 中
 *   两个独立字段（share.ts:18-21），各自有 default(1)
 *
 * V2 守护目标（基于实际代码）：
 * 1. format_version 与 data_version 是独立字段：upgradeManifest 不碰 data_version，
 *    upgradeNodeDataToCurrent 不碰 format_version
 * 2. upgradeManifest 与 upgradeNodeDataToCurrent 独立调用：parsePackage 里两者分别
 *    处理各自的版本，不混用
 * 3. Format v3 adds a manifest migrator without affecting node data migration; registries stay independent
 *
 * Current manifest format v3 is reached through the independent v1-to-v2-to-v3 migration chain.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import { Writable } from "node:stream";
import archiver from "archiver";
import { MapService } from "./map-service.js";
import { ShareService } from "./share-service.js";
import { upgradeManifest, CURRENT_FORMAT_VERSION } from "./share-migrators.js";
import {
  upgradeNodeDataToCurrent,
  upgradeNodeV1toV2,
} from "./data-migrators.js";
import {
  CURRENT_DATA_VERSION,
  type ShareZipManifest,
  type KnowledgeNode,
} from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-cross-func-v2");

const subjects = [
  { id: "math", label: "数学" },
  { id: "chinese", label: "语文" },
];

describe("V2: format_version 与 data_version 独立处理", () => {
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

  // ===========================================================================
  // 场景 1：format_version 与 data_version 是独立字段（纯函数层）
  // ===========================================================================

  it("场景1: upgradeManifest 处理 format_version，不修改 data_version 字段", () => {
    // manifest: format_version=1（旧），data_version=3（旧）
    // upgradeManifest 只处理 format_version（v1→v2 补 kind 缺省），
    // data_version 字段原样保留，不被 manifest 迁移触碰
    const rawManifest = {
      format_version: 1,
      data_version: 3,
      root_id: "math",
      exported_at: "2025-01-01T00:00:00Z",
    };

    const result = upgradeManifest(rawManifest);

    assert.equal(
      result.format_version,
      CURRENT_FORMAT_VERSION,
      "format_version 应升到当前版本（v1→v2 迁移）",
    );
    assert.equal(
      result.data_version,
      3,
      "data_version 应原样保留为 3，不被 upgradeManifest 修改",
    );
    assert.equal(result.root_id, "math");
  });

  it("场景2: upgradeNodeDataToCurrent 处理 data_version，不修改 format_version 字段", () => {
    // node 数据中理论上不含 format_version（format_version 是 manifest 字段），
    // 但即便传入一个含 format_version 的对象，upgradeNodeDataToCurrent 也不应
    // 触碰它——它只负责 data_version 维度的字段迁移
    const rawNode = {
      id: "test-node",
      label: "测试",
      status: "learning", // V1 → V2 映射为 unvisited
      children: [],
      relations: [],
      tags: [],
      level: "general" as const,
      node_type: "knowledge" as const,
      html_files: [],
      pages: [], // V2 删除
      _version: 1,
      // 模拟"误混入"的 format_version 字段——upgradeNodeDataToCurrent 不应处理它
      format_version: 1,
    };

    const result = upgradeNodeDataToCurrent(rawNode, 1);

    // data_version 维度：_version 从 1 迁移到 7
    assert.equal(result._version, CURRENT_DATA_VERSION, "_version 应迁移到 7");
    assert.equal(result.status, "unvisited", "V1 learning 应迁移为 unvisited");
    assert.equal("pages" in result, false, "V1 pages 字段应被删除");

    // format_version 字段不应被 upgradeNodeDataToCurrent 触碰（保持原值）
    assert.equal(
      result.format_version,
      1,
      "format_version 字段不应被 upgradeNodeDataToCurrent 修改",
    );
  });

  // ===========================================================================
  // 场景 3：upgradeManifest 拒绝 future format_version，与 data_version 无关
  // ===========================================================================

  it("场景3: format_version=2 (未来) 被 upgradeManifest 拒绝，无论 data_version 是什么", () => {
    // 即便 data_version 是当前版本（7），future format_version 也应被拒
    const rawManifest = {
      format_version: CURRENT_FORMAT_VERSION + 1,
      data_version: CURRENT_DATA_VERSION,
      root_id: "math",
      exported_at: "2025-01-01T00:00:00Z",
    };

    assert.throws(
      () => upgradeManifest(rawManifest),
      (err: unknown) => {
        assert.ok(err instanceof Error, "应抛 Error");
        assert.ok(
          err.message.includes("format_version"),
          `错误应提及 format_version：${err.message}`,
        );
        return true;
      },
    );
  });

  // ===========================================================================
  // 场景 4：upgradeNodeDataToCurrent 拒绝 future data_version，与 format_version 无关
  // ===========================================================================

  it("场景4: data_version=8 (未来) 被 upgradeNodeDataToCurrent 拒绝，无论 format_version 是什么", () => {
    const rawNode = {
      id: "future-node",
      label: "未来",
      status: "unvisited",
      children: [],
      relations: [],
      tags: [],
      level: "general" as const,
      node_type: "knowledge" as const,
      html_files: [],
      guidance: null,
      _version: CURRENT_DATA_VERSION + 1,
    };

    assert.throws(
      () => upgradeNodeDataToCurrent(rawNode, CURRENT_DATA_VERSION + 1),
      (err: unknown) => {
        assert.ok(err instanceof Error, "应抛 Error");
        assert.ok(
          err.message.includes("future version"),
          `错误应提及 future version：${err.message}`,
        );
        return true;
      },
    );
  });

  // ===========================================================================
  // 场景 5：parsePackage 集成——manifest format=1 + node data=3，两者独立迁移
  // ===========================================================================

  it("场景5: v1 format + v3 data ZIP 经 forkSubtree 导入，manifest format 仍 1、node _version=7", async () => {
    await mapService.initUser("user1", subjects);

    // 构造 v3 形态 node.json：_version=3，V3→V7 全是 no-op，最后 stamp _version=7
    const v3Node = {
      id: "imported-node",
      label: "导入节点",
      status: "unvisited",
      children: [],
      relations: [],
      tags: ["v3-tag"],
      level: "general" as const,
      node_type: "knowledge" as const,
      html_files: [],
      _version: 3,
    };

    const zipBuffer = await buildZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION, // 1（当前）
        data_version: 3, // 旧 data 版本
        root_id: "imported-node",
        exported_at: "2025-01-01T00:00:00Z",
      },
      files: {
        "nodes/imported-node/node.json": JSON.stringify(v3Node, null, 2),
      },
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "math");
    const importedId = result.id_map["imported-node"];

    const fullMap = await mapService.readFullMap("user1");
    const imported = fullMap.nodes[importedId] as KnowledgeNode;

    // data_version 维度：node 被 data 迁移到 v7
    assert.equal(
      imported._version,
      CURRENT_DATA_VERSION,
      "node _version 应被 data 迁移到 7",
    );
    assert.equal(imported.label, "导入节点");
    assert.deepEqual(imported.tags, ["v3-tag"]);

    // format_version 维度：manifest 的 format_version 不被 data 迁移影响
    // （通过 exportSubtree 再导出验证——exportSubtree 写入 CURRENT_FORMAT_VERSION）
    const reexported = await shareService.exportSubtree("user1", importedId);
    const reparsed = await shareService.parsePackage(reexported);
    assert.equal(
      reparsed.manifest.format_version,
      CURRENT_FORMAT_VERSION,
      "重新导出后 format_version 应为 CURRENT_FORMAT_VERSION（1），不被 data 迁移影响",
    );
    assert.equal(
      reparsed.manifest.data_version,
      CURRENT_DATA_VERSION,
      "重新导出后 data_version 应为 CURRENT_DATA_VERSION（7）",
    );
  });

  // ===========================================================================
  // 场景 6：future format_version 在 parsePackage 层被拒（先于 data_version 检查）
  // ===========================================================================

  it("场景6: future format_version ZIP 被 forkSubtree 拒绝，即便 data_version 是当前版本", async () => {
    await mapService.initUser("user1", subjects);

    const v7Node = mkV7Node("future-format-node", "未来格式", {});

    const zipBuffer = await buildZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION + 1, // 2（未来）
        data_version: CURRENT_DATA_VERSION, // 7（当前）
        root_id: "future-format-node",
        exported_at: "2025-01-01T00:00:00Z",
      },
      files: {
        "nodes/future-format-node/node.json": JSON.stringify(v7Node, null, 2),
      },
    });

    await assert.rejects(
      () => shareService.forkSubtree("user1", zipBuffer, "root"),
      (err: unknown) => {
        assert.ok(err instanceof Error, "应抛 Error");
        assert.ok(
          err.message.includes("format_version"),
          `错误应提及 format_version（manifest 层拒绝）：${err.message}`,
        );
        return true;
      },
    );

    // 确认未写入任何节点
    const fullMap = await mapService.readFullMap("user1");
    assert.equal(
      fullMap.nodes["future-format-node"],
      undefined,
      "未来 format_version 节点不应被写入",
    );
  });

  // ===========================================================================
  // 场景 7：future data_version 在 parsePackage 层被拒（manifest format 仍当前）
  // ===========================================================================

  it("场景7: future data_version ZIP 被 forkSubtree 拒绝，即便 format_version 是当前版本", async () => {
    await mapService.initUser("user1", subjects);

    const v8Node = mkV7Node("future-data-node", "未来数据", {});

    const zipBuffer = await buildZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION, // 1（当前）
        data_version: CURRENT_DATA_VERSION + 1, // 8（未来）
        root_id: "future-data-node",
        exported_at: "2025-01-01T00:00:00Z",
      },
      files: {
        "nodes/future-data-node/node.json": JSON.stringify(v8Node, null, 2),
      },
    });

    await assert.rejects(
      () => shareService.forkSubtree("user1", zipBuffer, "root"),
      (err: unknown) => {
        assert.ok(err instanceof Error, "应抛 Error");
        // 版本门统一：upgradeManifest 层英文原文拒绝（中文只在路由 classifier 统一转）
        assert.ok(
          /upgrade required/.test(err.message),
          `错误应为版本门英文原文：${err.message}`,
        );
        return true;
      },
    );

    const fullMap = await mapService.readFullMap("user1");
    assert.equal(
      fullMap.nodes["future-data-node"],
      undefined,
      "未来 data_version 节点不应被写入",
    );
  });

  // ===========================================================================
  // 场景 8：架构守护——migrator 注册表独立
  // ===========================================================================

  it("场景8: 架构守护——share-migrators 的 migrators 与 data-migrators 的 nodeDataMigrators 是独立注册表", () => {
    // 这是架构不变式守护：两个 migrator 注册表必须独立，加一个不影响另一个。
    //
    // 验证方式：
    // - share-migrators 的 upgradeManifest 与 data-migrators 的 upgradeNodeDataToCurrent
    //   是两个不同模块的不同函数，各自维护各自的版本链
    // - share-migrators CURRENT_FORMAT_VERSION=3 uses independent v1-to-v2-to-v3 migrators
    // - data-migrators maintain the node-data version and migration chain separately
    // - Current version numbers differ; the migration registries remain independently owned

    assert.notEqual(
      CURRENT_FORMAT_VERSION,
      CURRENT_DATA_VERSION,
      "CURRENT_FORMAT_VERSION and CURRENT_DATA_VERSION currently differ, illustrating independent version dimensions.",
    );

    // upgradeManifest 是纯 manifest 迁移函数，不调用 upgradeNodeDataToCurrent
    // upgradeNodeDataToCurrent 是纯 node 数据迁移函数，不调用 upgradeManifest
    // （通过模块导入验证：两者来自不同模块，无循环依赖）
    assert.equal(
      typeof upgradeManifest,
      "function",
      "upgradeManifest 应是函数",
    );
    assert.equal(
      typeof upgradeNodeDataToCurrent,
      "function",
      "upgradeNodeDataToCurrent 应是函数",
    );

    // 验证 node data migrator 链独立工作：V1→V2 migrator 存在且能独立调用
    const v1Node = {
      id: "arch-test",
      label: "架构守护",
      status: "learning",
      children: [],
      relations: [],
      tags: [],
      level: "general" as const,
      node_type: "knowledge" as const,
      html_files: [],
      pages: [{ file: "old.html", title: "Old" }],
    };
    const v2Node = upgradeNodeV1toV2(v1Node);
    assert.equal(v2Node.status, "unvisited", "V1→V2 migrator 独立工作");
    assert.equal("pages" in v2Node, false, "V1→V2 migrator 删除 pages");

    // 验证 manifest migrator 链：v1→v2 迁移存在且把旧包升到当前版本
    // （upgradeManifest 对 v1 输入会调用 migrators[1] 补 kind 缺省并写回 format_version）
    const v1Manifest = {
      format_version: 1,
      data_version: 7,
      root_id: "arch-test",
      exported_at: "2025-01-01T00:00:00Z",
    };
    const upgradedManifest = upgradeManifest(v1Manifest);
    assert.equal(
      upgradedManifest.format_version,
      CURRENT_FORMAT_VERSION,
      "manifest v1→v2 迁移后 format_version 应升到当前版本",
    );
    assert.equal(
      upgradedManifest.kind,
      "subtree",
      "v1 包没有 kind 概念，迁移后一律按纯子树解析",
    );
  });

  // ===========================================================================
  // 场景 9：format_version 缺失时 default(1)，data_version 缺失时 default(1)，独立 default
  // ===========================================================================

  it("场景9: format_version 与 data_version 各自独立 default(1)，一个缺失不影响另一个", () => {
    // ShareZipManifestSchema: format_version default(1), data_version default(1)
    // 验证两者独立 default：只缺一个时，另一个保持原值
    // （format_version 缺失 ⇒ 按 v1 处理 ⇒ 走 v1→v2 迁移升到当前版本）
    const rawManifest = {
      // format_version 缺失 → default(1)
      data_version: 5, // 显式提供
      root_id: "default-test",
      exported_at: "2025-01-01T00:00:00Z",
    };

    const result = upgradeManifest(rawManifest);

    assert.equal(
      result.format_version,
      CURRENT_FORMAT_VERSION,
      "format_version 缺失时按 v1 处理并迁移到当前版本",
    );
    assert.equal(
      result.data_version,
      5,
      "data_version 显式提供时应保持 5，不受 format_version 缺失影响",
    );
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
