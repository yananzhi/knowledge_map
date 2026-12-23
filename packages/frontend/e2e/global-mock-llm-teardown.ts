/**
 * global-mock-llm-teardown.ts — restore real user LLM configs and stop the global mock LLM.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fse from "fs-extra";
import type { MockLlmState } from "./global-mock-llm-setup.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORK_DIR = path.resolve(__dirname, "../../data-test/e2e-mock-llm");
const STATE_FILE = path.join(WORK_DIR, "state.json");

export default async function globalMockLlmTeardown(): Promise<void> {
  if (!fs.existsSync(STATE_FILE)) return;
  let state: MockLlmState;
  try {
    state = JSON.parse(fs.readFileSync(STATE_FILE, "utf-8")) as MockLlmState;
  } catch {
    return;
  }
  try { process.kill(state.pid); } catch {
    if (process.platform === "win32") {
      try {
        const { spawnSync } = await import("node:child_process");
        spawnSync("taskkill", ["/PID", String(state.pid), "/T", "/F"], { stdio: "ignore" });
      } catch { /* already gone */ }
    }
  }
  for (const entry of state.backups) {
    try {
      if (await fse.pathExists(entry.backup)) {
        await fse.ensureDir(path.dirname(entry.original));
        await fse.copy(entry.backup, entry.original, { overwrite: true });
      }
    } catch { /* best effort restore */ }
  }
  await fse.remove(WORK_DIR);
}
