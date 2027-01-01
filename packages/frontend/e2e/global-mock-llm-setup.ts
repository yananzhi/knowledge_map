/**
 * global-mock-llm-setup.ts — 默认 E2E 禁止外部 LLM 外呼。
 *
 * 非真机 E2E（未设 KW_E2E_REAL_LLM=1）启动本地 Mock LLM，并把 packages/backend/data 下
 * 所有用户 LLM 配置临时改写为指向该本地服务（备用配置备份到 data-test/e2e-mock-llm/）。
 * 这样任何页面/节点 guidance、标题生成、误触聊天等真实链路都只打到本地 mock；
 * global-mock-llm-teardown.ts 在全部用例结束后恢复原配置并杀掉 mock 进程。
 * KW_E2E_REAL_LLM=1 时跳过（真机套件使用真实配置；模型 seat/选区等自带本地 mock 的用例不受影响）。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fse from "fs-extra";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_ROOT = path.resolve(__dirname, "../../backend/data");
const WORK_DIR = path.resolve(__dirname, "../../data-test/e2e-mock-llm");
const STATE_FILE = path.join(WORK_DIR, "state.json");
const BACKUP_DIR = path.join(WORK_DIR, "backup");

export interface MockLlmState {
  readonly pid: number;
  readonly port: number;
  readonly backups: ReadonlyArray<{ readonly original: string; readonly backup: string }>;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function killPid(pid: number): Promise<void> {
  try {
    process.kill(pid);
  } catch {
    if (process.platform === "win32") {
      try {
        const { spawnSync } = await import("node:child_process");
        spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
      } catch { /* already gone */ }
    }
  }
}

async function restoreState(state: MockLlmState): Promise<void> {
  await killPid(state.pid);
  for (const entry of state.backups) {
    try {
      if (await fse.pathExists(entry.backup)) {
        await fse.ensureDir(path.dirname(entry.original));
        await fse.copy(entry.backup, entry.original, { overwrite: true });
      }
    } catch { /* best effort restore */ }
  }
}

function collectConfigPaths(): string[] {
  const paths: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(DATA_ROOT, { withFileTypes: true });
  } catch {
    return paths;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === "_knowledge-maps") {
      const spaceRoot = path.join(DATA_ROOT, entry.name);
      let users: fs.Dirent[] = [];
      try { users = fs.readdirSync(spaceRoot, { withFileTypes: true }); } catch { /* ignore */ }
      for (const user of users) {
        if (!user.isDirectory()) continue;
        const configPath = path.join(spaceRoot, user.name, "settings", "config.json");
        if (fs.existsSync(configPath)) paths.push(configPath);
      }
      continue;
    }
    if (entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
    const legacyConfig = path.join(DATA_ROOT, entry.name, "config.json");
    if (fs.existsSync(legacyConfig)) paths.push(legacyConfig);
  }
  return paths.sort();
}

export function rewriteConfigToMock(raw: unknown, port: number): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  const llms = record.llms;
  if (!llms || typeof llms !== "object" || Array.isArray(llms)) return false;
  let changed = false;
  for (const connection of Object.values(llms as Record<string, unknown>)) {
    if (!connection || typeof connection !== "object" || Array.isArray(connection)) continue;
    const conn = connection as Record<string, unknown>;
    conn.base_url = `http://127.0.0.1:${port}/v1`;
    conn.api_key = "mock-key";
    delete conn.proxy_url;
    delete conn.proxy;
    if (Array.isArray(conn.models)) {
      for (const model of conn.models) {
        if (model && typeof model === "object" && !Array.isArray(model)) {
          delete (model as Record<string, unknown>).proxy_url;
        }
      }
    }
    changed = true;
  }
  return changed;
}

async function waitReady(baseUrl: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/v1/models`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`E2E mock LLM did not become ready at ${baseUrl}`);
}

export default async function globalMockLlmSetup(): Promise<void> {
  if (process.env.KW_E2E_REAL_LLM === "1") return;

  // Recover from a previously interrupted run before re-backing up.
  if (fs.existsSync(STATE_FILE)) {
    try {
      const previous = JSON.parse(fs.readFileSync(STATE_FILE, "utf-8")) as MockLlmState;
      await restoreState(previous);
    } catch { /* ignore corrupt state */ }
    await fse.remove(STATE_FILE);
    await fse.remove(BACKUP_DIR);
  }

  const port = await getFreePort();
  const backups: Array<{ original: string; backup: string }> = [];
  await fse.ensureDir(BACKUP_DIR);
  for (const configPath of collectConfigPaths()) {
    try {
      const raw: unknown = JSON.parse(await fse.readFile(configPath, "utf-8"));
      if (!rewriteConfigToMock(raw, port)) continue;
      const backupPath = path.join(
        BACKUP_DIR,
        path.relative(DATA_ROOT, configPath).replace(/[\\/]/g, "__"),
      );
      await fse.copy(configPath, backupPath, { overwrite: true });
      backups.push({ original: configPath, backup: backupPath });
      await fse.writeFile(configPath, JSON.stringify(raw, null, 2) + "\n", "utf-8");
    } catch { /* skip unreadable/non-standard configs */ }
  }

  const child = spawn(
    process.execPath,
    ["--import", "tsx", path.join(__dirname, "mock-llm-server-cli.ts")],
    {
      cwd: path.resolve(__dirname, ".."),
      env: { ...process.env, KW_E2E_MOCK_LLM_PORT: String(port) },
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    },
  );
  child.unref();
  if (!child.pid) throw new Error("Failed to spawn E2E mock LLM server");
  try {
    await waitReady(`http://127.0.0.1:${port}`);
  } catch (err) {
    await killPid(child.pid);
    throw err;
  }
  const state: MockLlmState = { pid: child.pid, port, backups };
  await fse.writeJson(STATE_FILE, state, { spaces: 2 });
}
