import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { removeDirWithRetry } from "../../_test-utils.js";
import { MapService } from "../map-service.js";
import { ChatService } from "../chat-service.js";
import { recoverConcurrencyState } from "./recovery.js";
import { resolveInternalPaths } from "./internal-paths.js";
import { resetAllMapRuntimeStatesForTests } from "./runtime-state.js";

const WORKER = fileURLToPath(new URL("./testing/add-node-crash-worker.ts", import.meta.url));
const prevMode = process.env.KW_CONCURRENCY_MODE;

function runWorker(
  root: string,
  crashPoint: string,
  parentId: string,
  nodeId: string,
  extraArgs: readonly string[] = [],
): Promise<{ stdout: string; stderr: string; code: number | null; signal: string | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", WORKER, root, crashPoint, parentId, nodeId, ...extraArgs],
      {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          KW_CONCURRENCY_MODE: "domain",
          CODEBUDDY_SAFE_DELETE_ENABLED: "0",
        },
      },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`crash worker timed out at ${crashPoint}`));
    }, 20_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code, signal });
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function assertInternalClean(root: string): Promise<void> {
  const paths = resolveInternalPaths(root);
  const journals = await fse.readdir(paths.journalRoot).catch(() => [] as string[]);
  const staging = await fse.readdir(paths.stagingRoot).catch(() => [] as string[]);
  assert.deepEqual(journals, [], `journal leftovers: ${journals.join(",")}`);
  assert.deepEqual(staging, [], `staging leftovers: ${staging.join(",")}`);
}

describe("stage 2 T09 composite addNode transaction", () => {
  let root: string;

  beforeEach(async () => {
    process.env.KW_CONCURRENCY_MODE = "domain";
    root = await fse.mkdtemp(path.join(os.tmpdir(), "kw-addnode-tx-"));
    resetAllMapRuntimeStatesForTests();
    const svc = new MapService(root);
    await svc.initUser("u1", [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);
  });

  afterEach(async () => {
    if (prevMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
    else process.env.KW_CONCURRENCY_MODE = prevMode;
    resetAllMapRuntimeStatesForTests();
    await removeDirWithRetry(root);
  });

  it("commits node + mastery + parent index in one journal transaction with no leftovers", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "tx-normal", label: "正常节点" });
    const nodeDir = path.join(root, "u1", "nodes", "tx-normal");
    assert.equal(await fse.pathExists(path.join(nodeDir, "node.json")), true);
    assert.equal(await fse.pathExists(path.join(nodeDir, "mastery.json")), true);
    const parent = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.ok(parent.children.includes("tx-normal"));
    await assertInternalClean(root);
  });

  it("crashes after DECIDED and recovers the whole child-node composite", async () => {
    const result = await runWorker(root, "afterDecide", "math", "tx-child");
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);

    // Nothing visible before recovery, then the full final state appears.
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "tx-child", "node.json")), false);
    const preParent = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.equal(preParent.children.includes("tx-child"), false);

    await recoverConcurrencyState(root);
    const node = await fse.readJson(path.join(root, "u1", "nodes", "tx-child", "node.json"));
    assert.equal(node.label, "事务节点");
    const mastery = await fse.readJson(path.join(root, "u1", "nodes", "tx-child", "mastery.json"));
    assert.ok(typeof mastery === "object");
    const parent = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.ok(parent.children.includes("tx-child"));
    await assertInternalClean(root);
    // Second recovery is idempotent.
    await recoverConcurrencyState(root);
    await assertInternalClean(root);
  });

  it("crashes a standalone writeNode transaction and recovers node + mastery", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "tx-write", label: "旧名称" });
    const result = await new Promise<{ stdout: string; stderr: string; code: number | null }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          ["--import", "tsx", WORKER, root, "afterDecide", "math", "tx-write", "writeNode"],
          {
            cwd: process.cwd(),
            stdio: ["ignore", "pipe", "pipe"],
            env: {
              ...process.env,
              KW_CONCURRENCY_MODE: "domain",
              CODEBUDDY_SAFE_DELETE_ENABLED: "0",
            },
          },
        );
        let stdout = "";
        let stderr = "";
        child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf-8"); });
        child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf-8"); });
        child.once("exit", (code) => resolve({ stdout, stderr, code }));
        child.once("error", reject);
      },
    );
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    assert.equal(
      (await fse.readJson(path.join(root, "u1", "nodes", "tx-write", "node.json"))).label,
      "旧名称",
    );
    await recoverConcurrencyState(root);
    assert.equal(
      (await fse.readJson(path.join(root, "u1", "nodes", "tx-write", "node.json"))).label,
      "事务写节点",
    );
    const mastery = await fse.readJson(path.join(root, "u1", "nodes", "tx-write", "mastery.json"));
    assert.equal(typeof mastery, "object");
    await assertInternalClean(root);
  });

  it("crashes moveNode after DECIDED and recovers node parent + old/new parent children together", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "mv-node", label: "移动节点" });
    const result = await runWorker(root, "afterDecide", "math", "mv-node", ["moveNode", "chinese"]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);

    // No partial move is visible before recovery.
    const preNode = await fse.readJson(path.join(root, "u1", "nodes", "mv-node", "node.json"));
    assert.equal(preNode.parent, "math");
    const preMath = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    const preChinese = await fse.readJson(path.join(root, "u1", "nodes", "chinese", "node.json"));
    assert.ok(preMath.children.includes("mv-node"));
    assert.equal(preChinese.children.includes("mv-node"), false);

    await recoverConcurrencyState(root);
    const node = await fse.readJson(path.join(root, "u1", "nodes", "mv-node", "node.json"));
    assert.equal(node.parent, "chinese");
    const mathNode = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    const chineseNode = await fse.readJson(path.join(root, "u1", "nodes", "chinese", "node.json"));
    assert.equal(mathNode.children.includes("mv-node"), false);
    assert.ok(chineseNode.children.includes("mv-node"));
    await assertInternalClean(root);
  });

  it("recovers moveNode to root after all steps crashed before DONE", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "mv-root", label: "到根节点" });
    const result = await runWorker(root, "afterAllSteps", "math", "mv-root", ["moveNode", "root"]);
    assert.ok(result.stdout.includes("AT afterAllSteps"), result.stderr);
    assert.notEqual(result.code, 0);
    await recoverConcurrencyState(root);
    const map = await fse.readJson(path.join(root, "u1", "map.json"));
    assert.ok(map.children.some((entry: { id: string }) => entry.id === "mv-root"));
    const mathNode = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.equal(mathNode.children.includes("mv-root"), false);
    const node = await fse.readJson(path.join(root, "u1", "nodes", "mv-root", "node.json"));
    assert.equal(node.parent, undefined);
    await assertInternalClean(root);
  });

  it("crashes deleteNode after DECIDED and recovers directory move + parent + trash index", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "del-node", label: "删除节点" });
    const result = await runWorker(root, "afterDecide", "math", "del-node", ["deleteNode"]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "del-node")));
    const preMath = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.ok(preMath.children.includes("del-node"));

    await recoverConcurrencyState(root);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "del-node")), false);
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "_trash", "del-node", "node.json")));
    const mathNode = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.equal(mathNode.children.includes("del-node"), false);
    const trash = await fse.readJson(path.join(root, "u1", "_trash.json")).catch(() => null)
      ?? await fse.readJson(path.join(root, "u1", "nodes", "_trash.json")).catch(() => null);
    if (trash) {
      assert.ok(trash.entries.some((e: { id: string }) => e.id === "del-node"));
    }
    await assertInternalClean(root);
  });

  it("recovers deleteNode crashed after the directory rename step", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "del-mid", label: "中断删除" });
    const result = await runWorker(root, "afterStep:1", "math", "del-mid", ["deleteNode"]);
    assert.ok(result.stdout.includes("AT afterStep:1"), result.stderr);
    assert.notEqual(result.code, 0);
    // The rename step landed; parent/trash metadata are still pending until recovery.
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "del-mid")), false);
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "_trash", "del-mid", "node.json")));
    await recoverConcurrencyState(root);
    const mathNode = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.equal(mathNode.children.includes("del-mid"), false);
    await assertInternalClean(root);
  });

  it("crashes deleteNode with link cascade after DECIDED and recovers all items atomically", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "cascade-node", label: "被引用节点" });
    await svc.addLinkNode("u1", "math", {
      id: "cascade-link",
      label: "引用",
      link_target: "cascade-node",
    });
    const result = await runWorker(root, "afterDecide", "math", "cascade-node", ["deleteNode"]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);

    // Before recovery neither item is trashed and the parent still lists both.
    const nodeDir = path.join(root, "u1", "nodes", "cascade-node");
    const linkDir = path.join(root, "u1", "nodes", "cascade-link");
    assert.ok(await fse.pathExists(path.join(nodeDir, "node.json")));
    assert.ok(await fse.pathExists(path.join(linkDir, "node.json")));
    const preMath = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.ok(preMath.children.includes("cascade-node"));
    assert.ok(preMath.children.includes("cascade-link"));

    await recoverConcurrencyState(root);
    assert.equal(await fse.pathExists(nodeDir), false);
    assert.equal(await fse.pathExists(linkDir), false);
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "_trash", "cascade-node", "node.json")));
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "_trash", "cascade-link", "node.json")));
    const mathNode = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.equal(mathNode.children.includes("cascade-node"), false);
    assert.equal(mathNode.children.includes("cascade-link"), false);
    const trash = await fse.readJson(path.join(root, "u1", "nodes", "_trash.json"));
    assert.ok(trash.entries.some((e: { id: string }) => e.id === "cascade-node"));
    assert.ok(trash.entries.some((e: { id: string }) => e.id === "cascade-link"));
    await assertInternalClean(root);
  });

  it("crashes restoreNode after DECIDED and recovers directory + parent + trash index", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "res-node", label: "恢复节点" });
    await svc.deleteNode("u1", "res-node", { force: true });
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "res-node")), false);
    const result = await runWorker(root, "afterDecide", "math", "res-node", ["restoreNode"]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "res-node")), false);
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "_trash", "res-node", "node.json")));

    await recoverConcurrencyState(root);
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "res-node", "node.json")));
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "_trash", "res-node")), false);
    const mathNode = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.ok(mathNode.children.includes("res-node"));
    await assertInternalClean(root);
  });

  it("crashes addHtmlFile after DECIDED and recovers page bytes + node html_files + mastery", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "html-node", label: "页面节点" });
    const result = await runWorker(root, "afterDecide", "math", "html-node", ["addHtmlFile"]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    const htmlPath = path.join(root, "u1", "nodes", "html-node", "html-node.html");
    assert.equal(await fse.pathExists(htmlPath), false);
    await recoverConcurrencyState(root);
    assert.ok((await fse.readFile(htmlPath, "utf-8")).includes("事务页面"));
    const node = await fse.readJson(path.join(root, "u1", "nodes", "html-node", "node.json"));
    assert.ok(node.html_files.includes("html-node.html"));
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "html-node", "mastery.json")));
    await assertInternalClean(root);
  });

  it("recovers addHtmlFile crashed after the page file step", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "html-mid", label: "中叶节点" });
    const result = await runWorker(root, "afterStep:0", "math", "html-mid", ["addHtmlFile"]);
    assert.ok(result.stdout.includes("AT afterStep:0"), result.stderr);
    assert.notEqual(result.code, 0);
    const htmlPath = path.join(root, "u1", "nodes", "html-mid", "html-mid.html");
    assert.ok((await fse.readFile(htmlPath, "utf-8")).includes("事务页面"));
    const preNode = await fse.readJson(path.join(root, "u1", "nodes", "html-mid", "node.json"));
    assert.equal(preNode.html_files.includes("html-mid.html"), false);

    await recoverConcurrencyState(root);
    const node = await fse.readJson(path.join(root, "u1", "nodes", "html-mid", "node.json"));
    assert.ok(node.html_files.includes("html-mid.html"));
    await assertInternalClean(root);
  });

  it("crashes archiveHtmlFile after DECIDED and recovers rename + node html_files", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "arch-node", label: "归档节点" });
    await svc.addHtmlFiles("u1", "arch-node", [
      { filename: "one.html", content: "<html><body><p>one</p></body></html>" },
      { filename: "two.html", content: "<html><body><p>two</p></body></html>" },
    ]);
    const result = await runWorker(root, "afterDecide", "math", "arch-node", [
      "archiveHtmlFile",
      "two.html",
    ]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    const nodeDir = path.join(root, "u1", "nodes", "arch-node");
    assert.ok(await fse.pathExists(path.join(nodeDir, "two.html")));
    assert.equal(await fse.pathExists(path.join(nodeDir, "archive", "two.html")), false);
    await recoverConcurrencyState(root);
    assert.equal(await fse.pathExists(path.join(nodeDir, "two.html")), false);
    assert.ok((await fse.readFile(path.join(nodeDir, "archive", "two.html"), "utf-8")).includes("two"));
    const node = await fse.readJson(path.join(nodeDir, "node.json"));
    assert.equal(node.html_files.includes("two.html"), false);
    assert.ok(node.html_files.includes("one.html"));
    await assertInternalClean(root);
  });

  it("recovers archiveHtmlFile crashed after the rename step", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "arch-mid", label: "中断归档" });
    await svc.addHtmlFiles("u1", "arch-mid", [
      { filename: "one.html", content: "<html><body><p>one</p></body></html>" },
      { filename: "two.html", content: "<html><body><p>two</p></body></html>" },
    ]);
    const result = await runWorker(root, "afterStep:1", "math", "arch-mid", [
      "archiveHtmlFile",
      "two.html",
    ]);
    assert.ok(result.stdout.includes("AT afterStep:1"), result.stderr);
    assert.notEqual(result.code, 0);
    const nodeDir = path.join(root, "u1", "nodes", "arch-mid");
    assert.equal(await fse.pathExists(path.join(nodeDir, "two.html")), false);
    assert.ok(await fse.pathExists(path.join(nodeDir, "archive", "two.html")));
    const preNode = await fse.readJson(path.join(nodeDir, "node.json"));
    assert.ok(preNode.html_files.includes("two.html"));
    await recoverConcurrencyState(root);
    const node = await fse.readJson(path.join(nodeDir, "node.json"));
    assert.equal(node.html_files.includes("two.html"), false);
    await assertInternalClean(root);
  });

  it("crashes permanentDelete after DECIDED and recovers trash directory delete + trash index", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "perm-node", label: "永久删除节点" });
    await svc.deleteNode("u1", "perm-node", { force: true });
    const trashDir = path.join(root, "u1", "nodes", "_trash", "perm-node");
    const trashJsonPath = path.join(root, "u1", "nodes", "_trash.json");
    assert.ok(await fse.pathExists(path.join(trashDir, "node.json")));
    assert.ok((await fse.readJson(trashJsonPath)).entries.some((e: { id: string }) => e.id === "perm-node"));

    const result = await runWorker(root, "afterDecide", "math", "perm-node", ["permanentDelete"]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    assert.ok(await fse.pathExists(path.join(trashDir, "node.json")));
    await recoverConcurrencyState(root);
    assert.equal(await fse.pathExists(trashDir), false);
    assert.equal(
      (await fse.readJson(trashJsonPath)).entries.some((e: { id: string }) => e.id === "perm-node"),
      false,
    );
    await assertInternalClean(root);
  });

  it("recovers permanentDelete crashed after the directory delete step", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "perm-mid", label: "中断永久删除" });
    await svc.deleteNode("u1", "perm-mid", { force: true });
    const trashDir = path.join(root, "u1", "nodes", "_trash", "perm-mid");
    const trashJsonPath = path.join(root, "u1", "nodes", "_trash.json");
    const result = await runWorker(root, "afterStep:0", "math", "perm-mid", ["permanentDelete"]);
    assert.ok(result.stdout.includes("AT afterStep:0"), result.stderr);
    assert.notEqual(result.code, 0);
    // Directory tombstone step landed; the trash index still lists it until recovery.
    assert.equal(await fse.pathExists(trashDir), false);
    assert.ok((await fse.readJson(trashJsonPath)).entries.some((e: { id: string }) => e.id === "perm-mid"));
    await recoverConcurrencyState(root);
    assert.equal(
      (await fse.readJson(trashJsonPath)).entries.some((e: { id: string }) => e.id === "perm-mid"),
      false,
    );
    await assertInternalClean(root);
  });

  it("crashes moveFromInbox after DECIDED and recovers node + parent + inbox index atomically", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "inbox-src", label: "来源节点" });
    const source = await svc.readNode("u1", "inbox-src");
    await svc.addToInbox("u1", { ...source, id: "inbox-node", label: "收件箱节点", parent: "math" });
    const inboxPath = path.join(root, "u1", "nodes", "_inbox.json");
    assert.ok((await fse.readJson(inboxPath)).entries.some((e: { id: string }) => e.id === "inbox-node"));

    const result = await runWorker(root, "afterDecide", "math", "inbox-node", ["moveFromInbox"]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "inbox-node")), false);
    assert.ok((await fse.readJson(inboxPath)).entries.some((e: { id: string }) => e.id === "inbox-node"));

    await recoverConcurrencyState(root);
    assert.equal(
      (await fse.readJson(path.join(root, "u1", "nodes", "inbox-node", "node.json"))).label,
      "收件箱节点",
    );
    const mathNode = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.ok(mathNode.children.includes("inbox-node"));
    assert.equal((await fse.readJson(inboxPath)).entries.some((e: { id: string }) => e.id === "inbox-node"), false);
    await assertInternalClean(root);
  });

  it("crashes createWrongbookNode after DECIDED and recovers node + wrongbook.json atomically", async () => {
    const result = await runWorker(root, "afterDecide", "math", "unused", ["createWrongbookNode"]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    const wrongbookNodeId = "math-wrongbook";
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", wrongbookNodeId)), false);

    await recoverConcurrencyState(root);
    const node = await fse.readJson(path.join(root, "u1", "nodes", wrongbookNodeId, "node.json"));
    assert.equal(node.node_type, "page:wrongbook");
    assert.equal(node.label, "数学错题本");
    const wrongbook = await fse.readJson(path.join(root, "u1", "nodes", wrongbookNodeId, "wrongbook.json"));
    assert.deepEqual(wrongbook.entries, []);
    const mathNode = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.ok(mathNode.children.includes(wrongbookNodeId));
    await assertInternalClean(root);
  });

  it("crashes quiz evaluation + parent mastery after DECIDED and recovers both files", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "quiz-node", label: "测验节点", node_type: "page:quiz" });
    const result = await runWorker(root, "afterDecide", "math", "quiz-node", [
      "writeQuizEvaluationWithParent",
    ]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    const evalPath = path.join(root, "u1", "nodes", "quiz-node", "quiz-evaluation.json");
    assert.equal(await fse.pathExists(evalPath), false);
    await recoverConcurrencyState(root);
    assert.ok(await fse.pathExists(evalPath));
    const mastery = await fse.readJson(path.join(root, "u1", "nodes", "math", "mastery.json"));
    assert.equal(mastery.mastery, "事务掌握");
    await assertInternalClean(root);
  });

  it("crashes MCP batch additions after DECIDED and recovers all nodes/pages/parent indexes", async () => {
    const result = await runWorker(root, "afterDecide", "math", "unused", ["mcpBatch"]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "batch-a")), false);
    await recoverConcurrencyState(root);
    const a = await fse.readJson(path.join(root, "u1", "nodes", "batch-a", "node.json"));
    const b = await fse.readJson(path.join(root, "u1", "nodes", "batch-b", "node.json"));
    assert.equal(a.label, "批量A");
    assert.equal(b.label, "批量B");
    assert.ok(a.children.includes("batch-b"));
    assert.ok((await fse.readFile(path.join(root, "u1", "nodes", "batch-a", "batch-a.html"), "utf-8")).includes("A"));
    assert.ok((await fse.readFile(path.join(root, "u1", "nodes", "batch-b", "batch-b.html"), "utf-8")).includes("B"));
    const mathNode = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.ok(mathNode.children.includes("batch-a"));
    await assertInternalClean(root);
  });

  it("crashes renameNodeId after DECIDED and recovers old/new dirs, parent links and HTML URLs atomically", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "ren-old", label: "Old Name" });
    await svc.addHtmlFile(
      "u1",
      "ren-old",
      "ren-old.html",
      '<html><body><a href="/api/pages/u1/ren-old/ren-old.html">x</a></body></html>',
    );
    const result = await runWorker(root, "afterDecide", "math", "ren-old", [
      "renameNode",
      "ren-new",
    ]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "ren-old")), true);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "ren-new")), false);
    const preMath = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.ok(preMath.children.includes("ren-old"));

    await recoverConcurrencyState(root);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "ren-old")), false);
    const node = await fse.readJson(path.join(root, "u1", "nodes", "ren-new", "node.json"));
    assert.equal(node.id, "ren-new");
    assert.equal(node.label, "Old Name");
    assert.ok(node.html_files.includes("ren-old.html"));
    const html = await fse.readFile(
      path.join(root, "u1", "nodes", "ren-new", "ren-old.html"),
      "utf-8",
    );
    assert.ok(html.includes("/api/pages/u1/ren-new/ren-old.html"));
    const mathNode = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.ok(mathNode.children.includes("ren-new"));
    assert.equal(mathNode.children.includes("ren-old"), false);
    await assertInternalClean(root);
    await recoverConcurrencyState(root);
    await assertInternalClean(root);
  });

  it("crashes cloneSubtree after DECIDED and recovers all cloned dirs, links, pages and URLs atomically", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "clone-src", label: "Clone Source" });
    await svc.addNode("u1", "clone-src", { id: "clone-child", label: "Clone Child" });
    await svc.addHtmlFile(
      "u1",
      "clone-src",
      "clone-src.html",
      '<html><body><a href="/api/pages/u1/clone-src/clone-src.html">x</a></body></html>',
    );
    const result = await runWorker(root, "afterDecide", "math", "clone-src", [
      "cloneNode",
      "chinese",
    ]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "clone-src-n2")), false);
    const preChinese = await fse.readJson(path.join(root, "u1", "nodes", "chinese", "node.json"));
    assert.equal(preChinese.children.includes("clone-src-n2"), false);

    await recoverConcurrencyState(root);
    const clonedRoot = await fse.readJson(
      path.join(root, "u1", "nodes", "clone-src-n2", "node.json"),
    );
    assert.equal(clonedRoot.id, "clone-src-n2");
    assert.equal(clonedRoot.label, "Clone Source");
    assert.deepEqual(clonedRoot.children, ["clone-child-n2"]);
    const clonedChild = await fse.readJson(
      path.join(root, "u1", "nodes", "clone-child-n2", "node.json"),
    );
    assert.equal(clonedChild.parent, "clone-src-n2");
    const html = await fse.readFile(
      path.join(root, "u1", "nodes", "clone-src-n2", "clone-src.html"),
      "utf-8",
    );
    assert.ok(html.includes("/api/pages/u1/clone-src-n2/clone-src.html"));
    const chinese = await fse.readJson(path.join(root, "u1", "nodes", "chinese", "node.json"));
    assert.ok(chinese.children.includes("clone-src-n2"));
    // Source stays intact.
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "clone-src", "node.json")));
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "clone-child", "node.json")));
    await assertInternalClean(root);
    await recoverConcurrencyState(root);
    await assertInternalClean(root);
  });

  it("crashes mergeNodes after DECIDED and recovers merged node, trash moves, children and links atomically", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "math", { id: "src-a", label: "Source A" });
    await svc.addNode("u1", "math", { id: "src-b", label: "Source B" });
    await svc.addNode("u1", "src-a", { id: "grandchild", label: "Grandchild" });
    await svc.addLinkNode("u1", "math", {
      id: "link-src",
      label: "Link to A",
      link_target: "src-a",
    });
    await svc.addHtmlFile(
      "u1",
      "src-a",
      "src-a.html",
      '<html><body><a href="/api/pages/u1/src-a/src-a.html">a</a></body></html>',
    );
    await svc.addHtmlFile(
      "u1",
      "src-b",
      "src-b.html",
      '<html><body><b>b</b></body></html>',
    );
    const result = await runWorker(root, "afterDecide", "math", "merged-x", [
      "mergeNodes",
      "math",
      "src-a,src-b",
    ]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "merged-x")), false);
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "src-a", "node.json")));
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "src-b", "node.json")));
    const preMath = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.ok(preMath.children.includes("src-a"));
    assert.ok(preMath.children.includes("src-b"));

    await recoverConcurrencyState(root);
    const merged = await fse.readJson(path.join(root, "u1", "nodes", "merged-x", "node.json"));
    assert.equal(merged.id, "merged-x");
    assert.deepEqual([...merged.html_files].sort(), ["src-a.html", "src-b.html"]);
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "merged-x", "src-a.html")));
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "merged-x", "src-b.html")));
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "src-a")), false);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "src-b")), false);
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "_trash", "src-a", "node.json")));
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "_trash", "src-b", "node.json")));
    const trash = await fse.readJson(path.join(root, "u1", "nodes", "_trash.json"));
    assert.ok(trash.entries.some((e: { id: string }) => e.id === "src-a"));
    assert.ok(trash.entries.some((e: { id: string }) => e.id === "src-b"));
    const mathNode = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.ok(mathNode.children.includes("merged-x"));
    assert.equal(mathNode.children.includes("src-a"), false);
    assert.equal(mathNode.children.includes("src-b"), false);
    const grandchild = await fse.readJson(
      path.join(root, "u1", "nodes", "grandchild", "node.json"),
    );
    assert.equal(grandchild.parent, "merged-x");
    const link = await fse.readJson(path.join(root, "u1", "nodes", "link-src", "node.json"));
    assert.equal(link.link_target, "merged-x");
    await assertInternalClean(root);
    await recoverConcurrencyState(root);
    await assertInternalClean(root);
  });

  it("crashes batchPermanentDelete after DECIDED and recovers dirs, map root and relations atomically", async () => {
    const svc = new MapService(root);
    await svc.addNode("u1", "root", { id: "del-root", label: "Delete Root" });
    await svc.addNode("u1", "del-root", { id: "del-child", label: "Delete Child" });
    await svc.addNode("u1", "math", {
      id: "keep-node",
      label: "Keep",
      relations: ["del-root"],
    });
    const result = await runWorker(root, "afterDecide", "math", "unused", [
      "batchDelete",
      "del-root",
    ]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "del-root", "node.json")));
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "del-child", "node.json")));
    const preMap = await fse.readJson(path.join(root, "u1", "map.json"));
    assert.ok(preMap.children.some((entry: { id: string }) => entry.id === "del-root"));
    const preKeep = await fse.readJson(path.join(root, "u1", "nodes", "keep-node", "node.json"));
    assert.ok(preKeep.relations.includes("del-root"));

    await recoverConcurrencyState(root);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "del-root")), false);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "del-child")), false);
    const map = await fse.readJson(path.join(root, "u1", "map.json"));
    assert.equal(map.children.some((entry: { id: string }) => entry.id === "del-root"), false);
    const keep = await fse.readJson(path.join(root, "u1", "nodes", "keep-node", "node.json"));
    assert.deepEqual(keep.relations, []);
    await assertInternalClean(root);
    await recoverConcurrencyState(root);
    await assertInternalClean(root);
  });

  it("crashes fork import after DECIDED and recovers node, page, mastery and parent index atomically", async () => {
    const result = await runWorker(root, "afterDecide", "math", "fork-node", [
      "forkImport",
      "math",
    ]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "fork-node")), false);
    const preMath = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.equal(preMath.children.includes("fork-node"), false);

    await recoverConcurrencyState(root);
    const node = await fse.readJson(path.join(root, "u1", "nodes", "fork-node", "node.json"));
    assert.equal(node.id, "fork-node");
    assert.equal(node.label, "Fork Import");
    assert.deepEqual(node.html_files, ["fork-page.html"]);
    assert.equal(node.primary_html_file, "fork-page.html");
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "fork-node", "mastery.json")));
    const html = await fse.readFile(
      path.join(root, "u1", "nodes", "fork-node", "fork-page.html"),
      "utf-8",
    );
    assert.ok(html.includes("fork page"));
    const mathNode = await fse.readJson(path.join(root, "u1", "nodes", "math", "node.json"));
    assert.ok(mathNode.children.includes("fork-node"));
    await assertInternalClean(root);
    await recoverConcurrencyState(root);
    await assertInternalClean(root);
  });

  it("crashes chat session creation after DECIDED and recovers session + _index.json atomically", async () => {
    const result = await runWorker(root, "afterDecide", "math", "unused", [
      "chatCreateSession",
    ]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    const sessionsDir = path.join(root, "u1", "chat-sessions");
    const indexPath = path.join(sessionsDir, "_index.json");
    assert.equal(await fse.pathExists(indexPath), false, "index must not be applied before recovery");

    await recoverConcurrencyState(root);
    const index = await fse.readJson(indexPath);
    assert.equal(index.sessions.length, 1);
    assert.equal(index.sessions[0].title, "crash-chat");
    const sessionPath = path.join(sessionsDir, `${index.sessions[0].id}.json`);
    assert.ok(await fse.pathExists(sessionPath));
    const session = await fse.readJson(sessionPath);
    assert.equal(session.title, "crash-chat");
    assert.ok(index.active_session_id);
    await assertInternalClean(root);
    await recoverConcurrencyState(root);
    await assertInternalClean(root);
  });

  it("crashes chat appendMessage after DECIDED and recovers session message + index count atomically", async () => {
    const chat = new ChatService(root);
    const session = await chat.createSession("u1", { title: "append-crash" });
    const result = await runWorker(root, "afterDecide", "math", "unused", [
      "chatAppendMessage",
      session.id,
    ]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    const sessionPath = path.join(root, "u1", "chat-sessions", `${session.id}.json`);
    const indexPath = path.join(root, "u1", "chat-sessions", "_index.json");
    assert.equal((await fse.readJson(sessionPath)).messages.length, 0, "append must not be applied before recovery");
    assert.equal((await fse.readJson(indexPath)).sessions.find((s: { id: string }) => s.id === session.id).message_count, 0);

    await recoverConcurrencyState(root);
    const sessionAfter = await fse.readJson(sessionPath);
    assert.equal(sessionAfter.messages.length, 1);
    assert.equal(sessionAfter.messages[0].content, "crash-msg");
    const indexAfter = await fse.readJson(indexPath);
    assert.equal(indexAfter.sessions.find((s: { id: string }) => s.id === session.id).message_count, 1);
    await assertInternalClean(root);
    await recoverConcurrencyState(root);
    await assertInternalClean(root);
  });

  it("crashes chat deleteSession after DECIDED and recovers file removal + index update atomically", async () => {
    const chat = new ChatService(root);
    const session = await chat.createSession("u1", { title: "delete-crash" });
    const sessionPath = path.join(root, "u1", "chat-sessions", `${session.id}.json`);
    const indexPath = path.join(root, "u1", "chat-sessions", "_index.json");
    const result = await runWorker(root, "afterDecide", "math", "unused", [
      "chatDeleteSession",
      session.id,
    ]);
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    assert.notEqual(result.code, 0);
    assert.equal(await fse.pathExists(sessionPath), true, "delete must not be applied before recovery");
    assert.ok((await fse.readJson(indexPath)).sessions.some((s: { id: string }) => s.id === session.id));

    await recoverConcurrencyState(root);
    assert.equal(await fse.pathExists(sessionPath), false);
    const indexAfter = await fse.readJson(indexPath);
    assert.equal(indexAfter.sessions.some((s: { id: string }) => s.id === session.id), false);
    await assertInternalClean(root);
    await recoverConcurrencyState(root);
    await assertInternalClean(root);
  });

  it("crashes after all steps but before DONE and recovers a root-node map index", async () => {
    const result = await runWorker(root, "afterAllSteps", "root", "tx-root");
    assert.ok(result.stdout.includes("AT afterAllSteps"), result.stderr);
    assert.notEqual(result.code, 0);
    await recoverConcurrencyState(root);
    const map = await fse.readJson(path.join(root, "u1", "map.json"));
    assert.ok(map.children.some((entry: { id: string }) => entry.id === "tx-root"));
    const node = await fse.readJson(path.join(root, "u1", "nodes", "tx-root", "node.json"));
    assert.equal(node.label, "事务节点");
    await assertInternalClean(root);
  });
});
