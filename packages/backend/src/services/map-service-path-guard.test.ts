/**
 * 写盘路径护栏必须**跨平台**。
 *
 * `addHtmlFiles` 的最后一道写盘逃逸闸用 `path.isAbsolute` 判绝对路径，而 Node 的
 * `path` 模块是**平台相关**的：macOS/Linux 上 `C:/evil.html`、`\\\\srv\\share\\x.html`
 * 都不是绝对路径（会被拼进盘内，不抛错），Windows 上才是。同一份数据可能在
 * Windows / macOS 之间流转，守卫语义必须一致，否则「本机能过、换台机器就能写越界」。
 *
 * 这里锁定：posix 与 win32 两种绝对路径**都**必须被拒绝，且拒绝后不落盘。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "./map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-map-path-guard");
const USER = "user1";
const NODE_ID = "guard-node";
const subjects = [{ id: "math", label: "数学" }];

describe("MapService.addHtmlFiles 写盘路径护栏（跨平台）", () => {
  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
    await service.initUser(USER, subjects);
    await service.addNode(USER, "math", {
      id: NODE_ID,
      label: NODE_ID,
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
      html_files: [],
    });
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  const badFilenames = [
    "../evil.html",
    "a/../../evil.html",
    "/abs.html",
    "C:/abs.html",
    "C:\\abs.html",
    "\\\\server\\share\\abs.html",
  ];

  for (const bad of badFilenames) {
    it(`拒绝非法文件名且不落盘：${JSON.stringify(bad)}`, async () => {
      await assert.rejects(
        () => service.addHtmlFile(USER, NODE_ID, bad, "<h1>x</h1>"),
        /拒绝写入非法文件名/,
        `${JSON.stringify(bad)} 必须被守卫**本身**拒绝（跨平台语义一致），而不是靠 ENOENT 等旁路失败`,
      );

      // 拒绝后不得落盘页面文件（防「半写」）；node.json / mastery.json 是节点自有元数据文件
      const nodeDir = path.join(TEST_DIR, USER, "nodes", NODE_ID);
      const entries = await fse.readdir(nodeDir).catch(() => [] as string[]);
      const stray = entries.filter((e) => e !== "node.json" && e !== "mastery.json");
      assert.deepEqual(stray, [], `拒绝后不得落盘页面文件，实际: ${stray.join(", ")}`);
    });
  }
});
