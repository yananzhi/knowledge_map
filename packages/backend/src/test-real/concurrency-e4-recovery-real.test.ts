/**
 * E4: real LLM + real backend startup + parent-driven SIGKILL during an MCP
 * batch apply (after the node directory step) + same-entry restart recovery.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import fse from "fs-extra";
import { resolveRealLLMConfig } from "./_helpers.js";
import { MapService } from "../services/map-service.js";
import { ConfigService } from "../services/config-service.js";
import { removeDirWithRetry } from "../_test-utils.js";

const ENTRY = "src/index.ts";
const USER = "e4-user";
const MCP_TOKEN = "e4-mcp-token";
const BATCH_KEY = "obs-batch-key";

function parseSSE(text: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const chunk of text.split("\n\n")) {
    const dataLine = chunk.split("\n").find((l) => l.startsWith("data: "));
    if (!dataLine) continue;
    try {
      events.push(JSON.parse(dataLine.slice("data: ".length)) as Record<string, unknown>);
    } catch {
      // ignore non-JSON chunk
    }
  }
  return events;
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return port;
}

async function waitForHealth(baseUrl: string, child: ChildProcess, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`backend exited before ready (code=${substrings(child.exitCode)} signal=${substrings(child.signalCode)})`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise<void>((r) => setTimeout(r, 150));
  }
  throw new Error("backend did not become healthy in time");
}

function substrings(value: number | null): string {
  return value === null ? "null" : String(value);
}

async function waitFor(predicate: () => Promise<boolean>, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise<void>((r) => setTimeout(r, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function findNodeDir(root: string, nodeId: string): Promise<string> {
  const candidates: string[] = [];
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > 5) return;
    let entries: fs.Dirent[];
    try {
      entries = await fse.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === ".kw-concurrency") continue;
      const full = path.join(dir, entry.name);
      if (entry.name === "nodes") {
        const candidate = path.join(full, nodeId);
        if (await fse.pathExists(path.join(candidate, "node.json"))) candidates.push(candidate);
      }
      await visit(full, depth + 1);
    }
  };
  await visit(root, 0);
  assert.ok(candidates.length > 0, `could not find node dir for ${nodeId}`);
  return candidates[0]!;
}

async function startBackend(
  dir: string,
  port: number,
  childLog: string,
): Promise<ChildProcess> {
  fs.mkdirSync(path.dirname(childLog), { recursive: true });
  const fd = fs.openSync(childLog, "a");
  const child = spawn(process.execPath, ["--import", "tsx", ENTRY], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATA_DIR: dir,
      BACKEND_PORT: String(port),
      BACKEND_HOST: "127.0.0.1",
      AUTH_USERNAME: "",
      AUTH_PASSWORD: "",
      KW_MCP_TOKEN: MCP_TOKEN,
      KW_CONCURRENCY_MODE: "domain",
      CODEBUDDY_SAFE_DELETE_ENABLED: "0",
    },
    stdio: ["ignore", fd, fd],
  });
  await waitForHealth(`http://127.0.0.1:${port}`, child);
  return child;
}

async function stopChild(child: ChildProcess, kill = true): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (kill) child.kill("SIGKILL");
  else child.kill();
  await once(child, "exit");
}

async function chatTurn(baseUrl: string, message: string, timeoutMs = 300_000): Promise<{
  status: number;
  text: string;
  events: Array<Record<string, unknown>>;
}> {
  const res = await fetch(`${baseUrl}/api/chat/${USER}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  return { status: res.status, text, events: parseSSE(text) };
}

describe("E4 real LLM + backend startup + kill/recovery", () => {
  it(
    "builds target/link/page with real agent, survives killed MCP batch apply, and a new real turn reads the recovered map",
    { timeout: 15 * 60 * 1000 },
    async () => {
      const dir = path.join(process.cwd(), `data-test-e4-real-${process.pid}-${Date.now()}`);
      const childLog = path.join(process.cwd(), "data", "logs", "e4-child-backend.log");
      const port = await freePort();
      const baseUrl = `http://127.0.0.1:${port}`;
      const real = await resolveRealLLMConfig();
      assert.ok(real, "real LLM config must exist for E4");
      let child: ChildProcess | null = null;
      try {
        await removeDirWithRetry(dir);
        const map = new MapService(dir);
        await map.initUser(USER, [
          { id: "math", label: "数学" },
          { id: "chinese", label: "语文" },
        ]);
        const config = {
          active_llm: "real-llm",
          llms: {
            "real-llm": {
              protocol: real.protocol,
              provider: real.provider,
              model: real.model,
              api_key: real.api_key,
              base_url: real.base_url,
              max_tokens: real.max_tokens,
              vision: real.vision,
              openai_store: real.openai_store,
            },
          },
        };
        await new ConfigService(dir).writeConfig(USER, config as never);

        child = await startBackend(dir, port, childLog);

        // 1. Real Agent builds target node + page and link node.
        const buildPrompt =
          "请完成三个工具操作（可用一次或多次工具调用）：" +
          "1）在数学父节点 math 下创建节点：node_id=math-obs-target，node_label=E4目标，并传入完整 HTML 页面，正文中必须原样包含标记 E4_PAGE_SIG；" +
          "2）在语文父节点 chinese 下创建软链接：parent_id=chinese，target_id=math-obs-target，link_id=chinese-obs-link，label=E4引用；" +
          "3）完成后简短报告结果，不要做其他修改。";
        const built = await chatTurn(baseUrl, buildPrompt);
        assert.equal(built.status, 200);
        assert.ok(
          built.events.some((e) => e.type === "done" && e.error !== true),
          `build turn did not finish normally: ${JSON.stringify(built.events.slice(-6))}`,
        );
        const targetNodeDir = await findNodeDir(dir, "math-obs-target");
        const mapDir = path.dirname(path.dirname(targetNodeDir));
        const targetHtmlDir = targetNodeDir;
        const node = await fse.readJson(path.join(targetNodeDir, "node.json")) as {
          id: string;
          label: string;
          html_files?: string[];
          primary_html_file?: string | null;
        };
        assert.equal(node.id, "math-obs-target");
        assert.equal(node.label, "E4目标");
        assert.ok(Array.isArray(node.html_files) && node.html_files.length > 0, "target must have an HTML page");
        let targetHtml = "";
        for (const file of node.html_files ?? []) {
          const candidate = path.join(targetHtmlDir, file);
          if (await fse.pathExists(candidate)) {
            targetHtml += await fse.readFile(candidate, "utf-8");
          }
        }
        assert.ok(targetHtml.includes("E4_PAGE_SIG"), "target page must contain the real-agent marker");
        const linkNodeDir = await findNodeDir(dir, "chinese-obs-link");
        const linkNode = await fse.readJson(path.join(linkNodeDir, "node.json")) as {
          link_target?: string;
          parent?: string;
        };
        assert.equal(linkNode.link_target, "math-obs-target");
        assert.equal(linkNode.parent, "chinese");

        // 2. MCP batch preview, then confirm/apply; kill the child right after
        //    the first batch node directory appears (post-DECIDED directory step).
        const extraChildren = Array.from({ length: 10 }, (_, idx) => {
          const suffix = String.fromCharCode(97 + idx);
          return {
            parent_id: "math-obs-batch-target",
            node_id: `math-obs-batch-child${suffix}`,
            label: `E4批量补页${idx + 2}`,
            filename: `math-obs-batch-child${suffix}.html`,
            content: `<html><body><h1>E4批量补页${idx + 2}</h1><p>${"E4_BATCH_PAD.".repeat(2000)}</p></body></html>`,
          };
        });
        const items = [
          {
            parent_id: "math",
            node_id: "math-obs-batch-target",
            label: "E4批量目标",
            filename: "math-obs-batch-target.html",
            content: "<html><body><h1>E4批量目标</h1><p id=\"e4-batch-sig\">E4_BATCH_SIG</p></body></html>",
          },
          {
            parent_id: "math-obs-batch-target",
            node_id: "math-obs-batch-child",
            label: "E4批量子页",
            filename: "math-obs-batch-child.html",
            content: "<html><body><h1>E4批量子页</h1><p>E4_BATCH_CHILD</p></body></html>",
          },
          ...extraChildren,
        ];
        const mcpHeaders = {
          "content-type": "application/json",
          "x-kw-mcp-token": MCP_TOKEN,
        };
        const previewRes = await fetch(`${baseUrl}/api/mcp/v1/users/${USER}/batch/preview`, {
          method: "POST",
          headers: mcpHeaders,
          body: JSON.stringify({ items }),
        });
        const previewText = await previewRes.text();
        assert.equal(previewRes.status, 200, previewText);
        const preview = JSON.parse(previewText) as { preview_token: string; revision: number };
        assert.ok(preview.preview_token);

        const applyBody = {
          preview_token: preview.preview_token,
          idempotency_key: BATCH_KEY,
          items,
          confirm: true,
        };
        const applyPromise = fetch(`${baseUrl}/api/mcp/v1/users/${USER}/batch/apply`, {
          method: "POST",
          headers: mcpHeaders,
          body: JSON.stringify(applyBody),
        }).then(async (res) => ({ status: res.status, text: await res.text() })).catch((err) => ({ error: String(err) }));

        const batchDir = path.join(mapDir, "nodes", "math-obs-batch-target");
        await waitFor(
          async () => fse.pathExists(batchDir),
          "batch target directory step to appear",
          30_000,
        );
        await stopChild(child, true);
        await applyPromise;
        child = null;

        // 3. Restart the same entry; startup recovery must roll the decided
        //    batch forward before health is ready.
        child = await startBackend(dir, port, childLog);
        const mapId = path.basename(mapDir);
        const recoveredMap = new MapService(path.dirname(mapDir));
        const batchNode = await recoveredMap.readNode(mapId, "math-obs-batch-target");
        assert.equal(batchNode.label, "E4批量目标");
        assert.ok(batchNode.html_files?.includes("math-obs-batch-target.html"));
        const batchChild = await recoveredMap.readNode(mapId, "math-obs-batch-child");
        assert.equal(batchChild.label, "E4批量子页");
        assert.equal(batchChild.parent, "math-obs-batch-target");
        const batchHtml = await fse.readFile(path.join(batchDir, "math-obs-batch-target.html"), "utf-8");
        assert.ok(batchHtml.includes("E4_BATCH_SIG"));

        // The old in-memory preview token is gone: a new confirmation attempt
        // with another idempotency key is rejected as expired/missing.
        const expiredRes = await fetch(`${baseUrl}/api/mcp/v1/users/${USER}/batch/apply`, {
          method: "POST",
          headers: mcpHeaders,
          body: JSON.stringify({
            preview_token: preview.preview_token,
            idempotency_key: `${BATCH_KEY}-second`,
            items,
            confirm: true,
          }),
        });
        assert.equal(expiredRes.status, 409, await expiredRes.text());

        // 4. New real turn after recovery reads the original page and legal topology.
        const readBack = await chatTurn(
          baseUrl,
          "请先调用 get_node 读取节点 math-obs-target（需要包含 HTML 页面内容）和节点 chinese-obs-link，然后只用一句话报告：math-obs-target 的标签、页面中的 E4_PAGE_SIG 标记、以及 chinese-obs-link 的 link_target 和 parent。不要修改任何数据。",
        );
        assert.equal(readBack.status, 200);
        const done = readBack.events.find((e) => e.type === "done");
        assert.ok(done && done.error !== true, "read-back turn must finish normally");
        const aiText = readBack.events
          .filter((e) => e.type === "text")
          .map((e) => String(e.content ?? ""))
          .join("");
        assert.ok(aiText.includes("E4目标"), `read-back should mention label: ${aiText}`);
        assert.ok(aiText.includes("E4_PAGE_SIG"), `read-back should mention page marker: ${aiText}`);
        assert.ok(aiText.includes("math-obs-target"), `read-back should mention link target: ${aiText}`);
        assert.ok(aiText.includes("chinese") || aiText.includes("语文"), `read-back should mention parent: ${aiText}`);
        // Disk still contains both the original agent-built state and recovered batch.
        assert.ok((await fse.readFile(path.join(assetPageDir(mapDir, "math-obs-target"), node.html_files![0]!), "utf-8")).includes("E4_PAGE_SIG"));
        assert.equal((await fse.readJson(path.join(linkNodeDir, "node.json"))).link_target, "math-obs-target");
        assert.ok(await fse.pathExists(path.join(mapDir, "nodes", "math-obs-batch-child", "node.json")));
      } finally {
        if (child) await stopChild(child, false).catch(() => undefined);
        await removeDirWithRetry(dir).catch(() => undefined);
      }
    },
  );
});

function assetPageDir(mapDir: string, nodeId: string): string {
  return path.join(mapDir, "nodes", nodeId);
}
