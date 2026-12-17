/**
 * history-preview-real.test.ts — 历史预览走**真实路由**的回归测试。
 *
 * 为什么必须新开一个文件：既有的 `history-routes.test.ts:18-132` 是**复制了一份 preview handler
 * 在自己的测试 app 里测**，真实 `history-routes.ts` 的 preview 分支没有任何直接覆盖
 * ⇒ 改它不会被现有测试发现（见 plan/tmp/2026-09-19-html-archive-design.md §6.1 的 T-H）。
 *
 * 锁两件事（都是归档方案落地前必须先修的真 bug）：
 *   ① C-1：html 检测必须**恰好 3 段路径**，`nodes/{id}/archive/old.html` 不得被算成节点页面；
 *   ② C-2：`html_file` 必须用 `pickPrimaryHtmlFile`（规范名优先），而不是 `htmlFiles[0]`（字母序）。
 *
 * 注意：路由的数据根来自请求范围（`app.mapService` 的 dataDir），测试通过
 * `app.decorate("mapService", new MapService(TEST_DIR))` 注入隔离目录。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { GitStateService } from "../services/git-state-service.js";
import { MapService } from "../services/map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-history-preview");
const USER = "preview-user";

interface PreviewNode {
  html_file?: string;
  html_files: string[];
  has_html: boolean;
}

describe("history preview (real route)", () => {
  let app: FastifyInstance;
  let git: GitStateService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    const { historyRoutes } = await import("./history-routes.js");
    app = Fastify({ logger: false });
    app.decorate("mapService", new MapService(TEST_DIR));
    await app.register(historyRoutes);
    await app.ready();
    git = new GitStateService(TEST_DIR);
    await git.ensureRepo(USER);
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  async function writeNodeFile(rel: string, content: string): Promise<void> {
    const full = path.join(TEST_DIR, USER, rel);
    await fse.ensureDir(path.dirname(full));
    await fse.writeFile(full, content, "utf-8");
  }

  async function previewAtHead(): Promise<{ nodes: Record<string, PreviewNode> }> {
    const head = await git.getHeadCommit(USER);
    const res = await app.inject({
      method: "GET",
      url: `/api/history/${USER}/preview/${head.fullHash}`,
    });
    assert.equal(res.statusCode, 200, `preview should be 200, got ${res.statusCode}: ${res.body}`);
    return res.json() as { nodes: Record<string, PreviewNode> };
  }

  it("C-1: archive/ subdirectory html is NOT a node page (exactly-3-segments rule)", async () => {
    await fse.outputJson(path.join(TEST_DIR, USER, "map.json"), { id: "root", label: "map", children: [] });
    await fse.outputJson(path.join(TEST_DIR, USER, "nodes", "n1", "node.json"), {
      id: "n1", label: "node one", parent: "root", status: "unvisited", children: [], relations: [],
      level: "general", tags: [], node_type: "knowledge", html_files: ["n1.html"], _version: 13,
    });
    await writeNodeFile("nodes/n1/n1.html", "<h1>n1</h1>");
    // 归档页：字母序排在 n1.html 之前，旧实现（前缀匹配）会把它当成展示页
    await writeNodeFile("nodes/n1/archive/aaa-old.html", "<h1>archived</h1>");
    await git.autoCommit(USER, "post-prompt: seed data");

    const { nodes } = await previewAtHead();
    assert.deepEqual(nodes.n1.html_files, ["n1.html"], "archived page must not appear in preview html_files");
    assert.equal(nodes.n1.html_file, "n1.html", "display page must not be stolen by the archived page");
  });

  it("C-2: multi-page node resolves to the canonical name (not alphabetical first)", async () => {
    const nodeId = "math-cube-nets-threethree-demo";
    await fse.outputJson(path.join(TEST_DIR, USER, "map.json"), { id: "root", label: "map", children: [] });
    await fse.outputJson(path.join(TEST_DIR, USER, "nodes", nodeId, "node.json"), {
      id: nodeId, label: "cube nets", parent: "root", status: "unvisited", children: [], relations: [],
      level: "general", tags: [], node_type: "page:intro",
      html_files: ["math-cube-nets-33-demo.html", `${nodeId}.html`], _version: 13,
    });
    await writeNodeFile(`nodes/${nodeId}/math-cube-nets-33-demo.html`, "<h1>33</h1>");
    await writeNodeFile(`nodes/${nodeId}/${nodeId}.html`, "<h1>canonical</h1>");
    await git.autoCommit(USER, "post-prompt: seed dual-page data");

    const { nodes } = await previewAtHead();
    assert.equal(
      nodes[nodeId].html_file,
      `${nodeId}.html`,
      "canonical name must win over alphabetical order (old code returned the -33-demo page)",
    );
    assert.deepEqual(
      [...nodes[nodeId].html_files].sort(),
      ["math-cube-nets-33-demo.html", `${nodeId}.html`],
    );
  });

  it("single-page node keeps its previous behaviour (regression guard)", async () => {
    await fse.outputJson(path.join(TEST_DIR, USER, "map.json"), { id: "root", label: "map", children: [] });
    await fse.outputJson(path.join(TEST_DIR, USER, "nodes", "plain", "node.json"), {
      id: "plain", label: "plain", parent: "root", status: "unvisited", children: [], relations: [],
      level: "general", tags: [], node_type: "knowledge", html_files: ["plain.html"], _version: 13,
    });
    await writeNodeFile("nodes/plain/plain.html", "<h1>plain</h1>");
    await git.autoCommit(USER, "post-prompt: seed single-page data");

    const { nodes } = await previewAtHead();
    assert.equal(nodes.plain.html_file, "plain.html");
    assert.deepEqual(nodes.plain.html_files, ["plain.html"]);
    assert.equal(nodes.plain.has_html, true);
  });
});
