/**
 * V3 交叉功能测试：导入旧版本后，HTML 内部 URL 重写对新旧 ID 都正确
 *
 * 守护不变式：
 * - INV-1/2（ID 格式 + 树结构）：HTML 内部 URL 指向的节点 ID 必须按新 idMap 正确重映射，
 *   重写后的 ID 仍匹配 NODE_ID_RE
 *
 * 风险：URL 指向错误节点。forkSubtree 导入子树时，HTML 内部 URL（格式
 * `/api/pages/{userId}/{nodeId}/`）必须按 idMap 重写：
 * - 冲突 ID（math→math-n2）的 URL 要重写为新 ID
 * - 非冲突 ID（chinese）的 URL 保持不变
 * - 旧版本数据先迁移再重写，URL 指向迁移后的新 ID
 *
 * 关键实现依据：
 * - share-service.ts:457 remapHtmlUrls —— 识别 `/api/pages/{userId}/{nodeId}/`，
 *   按 idMap keys（最长优先）做 alternation 正则，替换 nodeId + userId 段
 * - share-service.ts:321 forkSubtree 用 remapHtmlUrls(content, idMap, userId) 重写
 * - share-service.ts:204-217 parsePackage 先 upgradeNodeDataToCurrent 再 resolveConflicts
 *   （迁移先于冲突解决，迁移后的 ID 才进 idMap）
 * - 冲突后缀：math → math-n2（n 前缀后缀，见 resolveIdConflicts in node-id-utils）
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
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

const TEST_DIR = path.join(process.cwd(), "data-test-cross-func-v3");

const NODE_ID_RE = /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/;

const subjects = [
  { id: "math", label: "数学" },
  { id: "chinese", label: "语文" },
];

describe("V3: 导入后 HTML 内部 URL 重写对新旧 ID 都正确", () => {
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

  // --- 场景 1：冲突 ID 的 URL 重写 ---

  it("场景1: math 冲突→math-n2，HTML 里指向 math 的 URL 重写为 math-n2", async () => {
    await mapService.initUser("user1", subjects);

    // ZIP 的 math 节点 HTML 含指向 math 自身的内部 URL（导出者 userId 为 other-user）
    const html = [
      `<html><body>`,
      `<a href="/api/pages/other-user/math/page.html">跳到数学</a>`,
      `</body></html>`,
    ].join("\n");

    const v7Node = mkV7Node("math", "导入数学", {
      html_files: ["page.html"],
    });

    const zipBuffer = await buildZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION,
        data_version: CURRENT_DATA_VERSION,
        root_id: "math",
        exported_at: "2025-01-01T00:00:00Z",
      },
      files: {
        "nodes/math/node.json": JSON.stringify(v7Node, null, 2),
        "nodes/math/page.html": html,
      },
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root");

    // 冲突解决：math → math-n2
    const newId = result.id_map["math"];
    assert.equal(newId, "math-n2", `期望 math-n2，实际 ${newId}`);
    assert.ok(NODE_ID_RE.test(newId), `新 ID "${newId}" 必须合法`);

    // 读导入后的 HTML 文件
    const htmlPath = path.join(
      mapService.nodeDir("user1", newId),
      "page.html",
    );
    const writtenHtml = await fse.readFile(htmlPath, "utf-8");

    // URL 应重写为 math-n2，userId 段应改为导入者 user1
    assert.ok(
      writtenHtml.includes(`/api/pages/user1/${newId}/page.html`),
      `HTML 应含重写后的 URL /api/pages/user1/${newId}/page.html，实际：\n${writtenHtml}`,
    );
    // 不应再含旧 URL（other-user + math）
    assert.ok(
      !writtenHtml.includes("/api/pages/other-user/math/"),
      `HTML 不应再含旧 URL /api/pages/other-user/math/，实际：\n${writtenHtml}`,
    );
  });

  // --- 场景 2：非冲突 ID 的 URL 保持 ---

  it("场景2: HTML 指向不冲突的 imported-node，URL 重写后 ID 段不变、userId 段改写", async () => {
    await mapService.initUser("user1", subjects);

    const html = [
      `<html><body>`,
      `<a href="/api/pages/other-user/imported-node/page.html">自链接</a>`,
      `</body></html>`,
    ].join("\n");

    const v7Node = mkV7Node("imported-node", "导入节点", {
      html_files: ["page.html"],
    });

    const zipBuffer = await buildZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION,
        data_version: CURRENT_DATA_VERSION,
        root_id: "imported-node",
        exported_at: "2025-01-01T00:00:00Z",
      },
      files: {
        "nodes/imported-node/node.json": JSON.stringify(v7Node, null, 2),
        "nodes/imported-node/page.html": html,
      },
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root");
    const newId = result.id_map["imported-node"];
    // 不冲突 → ID 保持
    assert.equal(newId, "imported-node", `不冲突应保持 imported-node`);
    assert.ok(NODE_ID_RE.test(newId), `ID "${newId}" 必须合法`);

    const htmlPath = path.join(
      mapService.nodeDir("user1", newId),
      "page.html",
    );
    const writtenHtml = await fse.readFile(htmlPath, "utf-8");

    // ID 段不变，但 userId 段应从 other-user 改为 user1
    assert.ok(
      writtenHtml.includes(`/api/pages/user1/imported-node/page.html`),
      `HTML 应含 /api/pages/user1/imported-node/page.html（userId 改写），实际：\n${writtenHtml}`,
    );
    assert.ok(
      !writtenHtml.includes("/api/pages/other-user/"),
      `HTML 不应再含 other-user，实际：\n${writtenHtml}`,
    );
  });

  // --- 场景 3：混合 —— 同一 HTML 内冲突与非冲突 URL 都正确 ---

  it("场景3: HTML 同时指向 math(冲突→math-n2) 和 chinese(不冲突)，分别正确重写", async () => {
    await mapService.initUser("user1", subjects);

    // math 节点的 HTML 同时引用 math（自身，冲突）和 chinese（目标 map 已有，不在 ZIP 内，不冲突）
    const html = [
      `<html><body>`,
      `<a href="/api/pages/other-user/math/page.html">数学自身</a>`,
      `<a href="/api/pages/other-user/chinese/page.html">语文</a>`,
      `</body></html>`,
    ].join("\n");

    const v7Node = mkV7Node("math", "导入数学", {
      html_files: ["page.html"],
    });

    const zipBuffer = await buildZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION,
        data_version: CURRENT_DATA_VERSION,
        root_id: "math",
        exported_at: "2025-01-01T00:00:00Z",
      },
      files: {
        "nodes/math/node.json": JSON.stringify(v7Node, null, 2),
        "nodes/math/page.html": html,
      },
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root");
    const newMathId = result.id_map["math"];
    assert.equal(newMathId, "math-n2", `math 应映射为 math-n2`);

    const htmlPath = path.join(
      mapService.nodeDir("user1", newMathId),
      "page.html",
    );
    const writtenHtml = await fse.readFile(htmlPath, "utf-8");

    // math → math-n2（重写为新 ID）
    assert.ok(
      writtenHtml.includes(`/api/pages/user1/${newMathId}/page.html`),
      `应含重写后的 math URL /api/pages/user1/${newMathId}/page.html，实际：\n${writtenHtml}`,
    );
    // chinese → 保持 chinese（idMap 不含 chinese，remapHtmlUrls 不会动它）
    // 但 userId 段：chinese 不在 idMap keys 里，正则 alternation 不匹配 chinese，
    // 所以整个 URL（含 other-user）应保持原样
    assert.ok(
      writtenHtml.includes(`/api/pages/other-user/chinese/page.html`),
      `chinese 不在 idMap，URL 应保持原样（含 other-user），实际：\n${writtenHtml}`,
    );
    // 旧 math URL 不应存在
    assert.ok(
      !writtenHtml.includes("/api/pages/other-user/math/"),
      `不应再含旧 math URL，实际：\n${writtenHtml}`,
    );
  });

  // --- 场景 4：旧版本数据 + URL 重写组合 ---

  it("场景4: v1 ZIP(learning→unvisited 迁移) + HTML 含内部 URL，迁移后 URL 仍按新 idMap 重写", async () => {
    await mapService.initUser("user1", subjects);

    // v1 形态 node：status=learning（V2 迁移为 unvisited）+ pages 字段（V2 删除）
    const v1Node = {
      id: "math",
      label: "导入数学",
      status: "learning",
      children: [],
      relations: [],
      tags: ["v1-tag"],
      level: "general" as const,
      node_type: "knowledge" as const,
      html_files: ["page.html"],
      pages: [{ file: "page.html", title: "Old" }],
      _version: 1,
    };

    const html = [
      `<html><body>`,
      `<a href="/api/pages/other-user/math/page.html">数学</a>`,
      `</body></html>`,
    ].join("\n");

    const zipBuffer = await buildZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION,
        data_version: 1,
        root_id: "math",
        exported_at: "2025-01-01T00:00:00Z",
      },
      files: {
        "nodes/math/node.json": JSON.stringify(v1Node, null, 2),
        "nodes/math/page.html": html,
      },
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root");

    // 迁移先于冲突解决：迁移后仍是 id=math，与现有 math 冲突 → math-n2
    const newId = result.id_map["math"];
    assert.equal(newId, "math-n2", `迁移后冲突解决应为 math-n2`);
    assert.ok(NODE_ID_RE.test(newId), `新 ID "${newId}" 必须合法`);

    // 节点数据迁移正确
    const fullMap = await mapService.readFullMap("user1");
    const importedNode = fullMap.nodes[newId] as KnowledgeNode;
    assert.equal(importedNode._version, CURRENT_DATA_VERSION, "_version 应为 7");
    assert.equal(importedNode.status, "unvisited", "learning 应迁移为 unvisited");
    assert.equal("pages" in importedNode, false, "pages 应被迁移删除");
    // html_files 字段应含 page.html（forkSubtree 写盘后 push 进去）
    assert.ok(
      importedNode.html_files.includes("page.html"),
      `html_files 应含 page.html，实际：${JSON.stringify(importedNode.html_files)}`,
    );

    // HTML URL 重写正确（按新 idMap：math → math-n2，userId → user1）
    const htmlPath = path.join(
      mapService.nodeDir("user1", newId),
      "page.html",
    );
    const writtenHtml = await fse.readFile(htmlPath, "utf-8");
    assert.ok(
      writtenHtml.includes(`/api/pages/user1/${newId}/page.html`),
      `迁移+重写后 HTML 应含 /api/pages/user1/${newId}/page.html，实际：\n${writtenHtml}`,
    );
    assert.ok(
      !writtenHtml.includes("/api/pages/other-user/math/"),
      `不应再含旧 URL，实际：\n${writtenHtml}`,
    );
  });

  // --- 场景 5：多节点子树，HTML 跨节点互引（父冲突、子不冲突） ---

  it("场景5: math(冲突→math-n2) 的 HTML 引用子节点 math-fraction(不冲突)，URL 分别正确", async () => {
    await mapService.initUser("user1", subjects);

    const parentHtml = [
      `<html><body>`,
      `<a href="/api/pages/other-user/math/parent.html">自身</a>`,
      `<a href="/api/pages/other-user/math-fraction/child.html">子节点</a>`,
      `</body></html>`,
    ].join("\n");

    const childHtml = [
      `<html><body>`,
      `<a href="/api/pages/other-user/math/parent.html">父节点</a>`,
      `<a href="/api/pages/other-user/math-fraction/child.html">自身</a>`,
      `</body></html>`,
    ].join("\n");

    const v7Parent = mkV7Node("math", "导入数学", {
      children: ["math-fraction"],
      html_files: ["parent.html"],
    });
    const v7Child = mkV7Node("math-fraction", "分数", {
      parent: "math",
      html_files: ["child.html"],
    });

    const zipBuffer = await buildZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION,
        data_version: CURRENT_DATA_VERSION,
        root_id: "math",
        exported_at: "2025-01-01T00:00:00Z",
      },
      files: {
        "nodes/math/node.json": JSON.stringify(v7Parent, null, 2),
        "nodes/math/parent.html": parentHtml,
        "nodes/math-fraction/node.json": JSON.stringify(v7Child, null, 2),
        "nodes/math-fraction/child.html": childHtml,
      },
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root");
    const newParentId = result.id_map["math"];
    const newChildId = result.id_map["math-fraction"];
    assert.equal(newParentId, "math-n2", `父应映射为 math-n2`);
    assert.equal(newChildId, "math-fraction", `子应保持 math-fraction`);

    // 父节点 HTML：math→math-n2（重写），math-fraction→保持（但 userId 段…）
    // 注意：idMap 含 math 和 math-fraction 两个 key，alternation 最长优先会先匹配 math-fraction
    const parentHtmlPath = path.join(
      mapService.nodeDir("user1", newParentId),
      "parent.html",
    );
    const writtenParent = await fse.readFile(parentHtmlPath, "utf-8");

    // 父自身 URL 重写为 math-n2
    assert.ok(
      writtenParent.includes(`/api/pages/user1/${newParentId}/parent.html`),
      `父 HTML 应含重写的自身 URL /api/pages/user1/${newParentId}/parent.html，实际：\n${writtenParent}`,
    );
    // 子节点 URL：math-fraction 在 idMap 里（映射到自身），应重写 userId 段为 user1
    assert.ok(
      writtenParent.includes(`/api/pages/user1/math-fraction/child.html`),
      `父 HTML 应含子节点 URL /api/pages/user1/math-fraction/child.html（userId 改写），实际：\n${writtenParent}`,
    );
    // 不应含旧 other-user
    assert.ok(
      !writtenParent.includes("/api/pages/other-user/"),
      `父 HTML 不应再含 other-user，实际：\n${writtenParent}`,
    );

    // 子节点 HTML：同样重写
    const childHtmlPath = path.join(
      mapService.nodeDir("user1", newChildId),
      "child.html",
    );
    const writtenChild = await fse.readFile(childHtmlPath, "utf-8");
    assert.ok(
      writtenChild.includes(`/api/pages/user1/${newParentId}/parent.html`),
      `子 HTML 应含重写的父 URL /api/pages/user1/${newParentId}/parent.html，实际：\n${writtenChild}`,
    );
    assert.ok(
      writtenChild.includes(`/api/pages/user1/math-fraction/child.html`),
      `子 HTML 应含重写的自身 URL /api/pages/user1/math-fraction/child.html，实际：\n${writtenChild}`,
    );
  });

  // --- 场景 6：重写后所有 URL 指向的 ID 仍匹配 NODE_ID_RE ---

  it("场景6: 冲突解决+URL 重写后，HTML 内所有 /api/pages/ URL 的 nodeId 段匹配 NODE_ID_RE", async () => {
    await mapService.initUser("user1", subjects);

    const html = [
      `<html><body>`,
      `<a href="/api/pages/other-user/math/page.html">数学</a>`,
      `<a href="/api/pages/other-user/math-fraction/child.html">分数</a>`,
      `</body></html>`,
    ].join("\n");

    const v7Parent = mkV7Node("math", "导入数学", {
      children: ["math-fraction"],
      html_files: ["page.html"],
    });
    const v7Child = mkV7Node("math-fraction", "分数", {
      parent: "math",
    });

    const zipBuffer = await buildZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION,
        data_version: CURRENT_DATA_VERSION,
        root_id: "math",
        exported_at: "2025-01-01T00:00:00Z",
      },
      files: {
        "nodes/math/node.json": JSON.stringify(v7Parent, null, 2),
        "nodes/math/page.html": html,
        "nodes/math-fraction/node.json": JSON.stringify(v7Child, null, 2),
      },
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root");
    const newParentId = result.id_map["math"];
    const newChildId = result.id_map["math-fraction"];
    assert.ok(NODE_ID_RE.test(newParentId), `父 ID "${newParentId}" 必须合法`);
    assert.ok(NODE_ID_RE.test(newChildId), `子 ID "${newChildId}" 必须合法`);

    const htmlPath = path.join(
      mapService.nodeDir("user1", newParentId),
      "page.html",
    );
    const writtenHtml = await fse.readFile(htmlPath, "utf-8");

    // 提取所有 /api/pages/{userId}/{nodeId}/ 里的 nodeId 段，校验合法性
    const urlRe = /\/api\/pages\/[^/]+\/([a-z0-9-]+)\//g;
    let m: RegExpExecArray | null;
    const foundIds: string[] = [];
    while ((m = urlRe.exec(writtenHtml)) !== null) {
      foundIds.push(m[1]);
    }
    assert.ok(
      foundIds.length >= 2,
      `应至少找到 2 个 URL nodeId 段，实际 ${foundIds.length}：${JSON.stringify(foundIds)}`,
    );
    for (const id of foundIds) {
      assert.ok(
        NODE_ID_RE.test(id),
        `重写后 URL 指向的 ID "${id}" 必须匹配 NODE_ID_RE`,
      );
    }
  });

  // --- 边界：id_prefix + URL 重写 ---

  it("边界: id_prefix=shared- 使 math→shared-math(不冲突)，HTML URL 重写为新 ID", async () => {
    await mapService.initUser("user1", subjects);

    const html = [
      `<html><body>`,
      `<a href="/api/pages/other-user/math/page.html">数学</a>`,
      `</body></html>`,
    ].join("\n");

    const v7Node = mkV7Node("math", "带前缀导入", {
      html_files: ["page.html"],
    });

    const zipBuffer = await buildZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION,
        data_version: CURRENT_DATA_VERSION,
        root_id: "math",
        exported_at: "2025-01-01T00:00:00Z",
      },
      files: {
        "nodes/math/node.json": JSON.stringify(v7Node, null, 2),
        "nodes/math/page.html": html,
      },
    });

    const result = await shareService.forkSubtree("user1", zipBuffer, "root", {
      id_prefix: "shared-",
    });
    const newId = result.id_map["math"];
    assert.equal(newId, "shared-math", `期望 shared-math，实际 ${newId}`);
    assert.ok(NODE_ID_RE.test(newId), `前缀 ID "${newId}" 必须合法`);

    const htmlPath = path.join(
      mapService.nodeDir("user1", newId),
      "page.html",
    );
    const writtenHtml = await fse.readFile(htmlPath, "utf-8");
    assert.ok(
      writtenHtml.includes(`/api/pages/user1/${newId}/page.html`),
      `HTML 应含重写后的 URL /api/pages/user1/${newId}/page.html，实际：\n${writtenHtml}`,
    );
    assert.ok(
      !writtenHtml.includes("/api/pages/other-user/math/"),
      `不应再含旧 URL，实际：\n${writtenHtml}`,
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

/** 构造一个 v7 形态 node */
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
