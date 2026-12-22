import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fse from "fs-extra";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { removeDirWithRetry } from "../../_test-utils.js";
import {
  acquireDataRootOwnership,
  defaultOwnerDir,
  isProcessAlive,
  releaseAllOwnership,
} from "./process-ownership.js";
import { AlreadyOwnedError } from "./errors.js";

const HOLDER_SCRIPT = fileURLToPath(new URL("./testing/ownership-holder.ts", import.meta.url));
const WAIT_TIMEOUT_MS = 15_000;

function spawnHolder(dataRoot: string): ChildProcess {
  return spawn(process.execPath, ["--import", "tsx", HOLDER_SCRIPT, dataRoot], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CODEBUDDY_SAFE_DELETE_ENABLED: "0" },
  });
}

function waitForReady(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      reject(new Error(`holder did not become ready in ${WAIT_TIMEOUT_MS}ms: stdout=${stdout} stderr=${stderr}`));
    }, WAIT_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8");
      const match = /READY (\d+)/.exec(stdout);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]!);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`holder exited before READY: code=${code} signal=${signal} stderr=${stderr}`));
    });
  });
}

function waitForExit(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once("exit", () => resolve());
  });
}

describe("T14 data-root process ownership", () => {
  let root: string;

  beforeEach(async () => {
    root = await fse.mkdtemp(path.join(os.tmpdir(), "kw-owner-test-"));
  });

  afterEach(async () => {
    await releaseAllOwnership();
    await removeDirWithRetry(root);
  });

  it("rejects a second acquire in the same process and releases cleanly", async () => {
    const first = await acquireDataRootOwnership(root);
    assert.equal(first.isHeld(), true);
    await assert.rejects(
      () => acquireDataRootOwnership(root),
      (err: unknown) => err instanceof AlreadyOwnedError && err.ownerPid === process.pid,
    );
    await first.release();
    assert.equal(first.isHeld(), false);
    assert.equal(await fse.pathExists(defaultOwnerDir(root)), false);

    const second = await acquireDataRootOwnership(root);
    assert.equal(second.isHeld(), true);
    await second.release();
    // release is idempotent
    await second.release();
  });

  it("treats path aliases as the same ownership domain", async () => {
    const alias = path.join(root, "nested", "..");
    await fse.ensureDir(path.join(root, "nested"));
    const handle = await acquireDataRootOwnership(root);
    await assert.rejects(
      () => acquireDataRootOwnership(alias),
      (err: unknown) => err instanceof AlreadyOwnedError,
    );
    await handle.release();
  });

  it("rejects a second live process and lets it acquire after a hard kill", async () => {
    const child = spawnHolder(root);
    let childPid = 0;
    try {
      const pidText = await waitForReady(child);
      childPid = Number(pidText);
      assert.ok(isProcessAlive(childPid), "holder child should be alive");

      await assert.rejects(
        () => acquireDataRootOwnership(root),
        (err: unknown) => err instanceof AlreadyOwnedError && err.ownerPid === childPid,
      );

      // Hard kill: simulates a crash (no release path runs).
      child.kill("SIGKILL");
      await waitForExit(child);

      const handle = await acquireDataRootOwnership(root);
      assert.equal(handle.isHeld(), true);
      await handle.release();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await waitForExit(child);
    }
  });

  it("lets a spawned process report AlreadyOwned when the parent holds the root", async () => {
    const handle = await acquireDataRootOwnership(root);
    try {
      const child = spawnHolder(root);
      const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        let stderr = "";
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("holder child did not exit"));
        }, WAIT_TIMEOUT_MS);
        child.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf-8");
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve({ code, stderr });
        });
      });
      assert.equal(result.code, 2, result.stderr);
      assert.match(result.stderr, /DATA_ROOT_ALREADY_OWNED/);
    } finally {
      await handle.release();
    }
  });

  it("reclaims an ownership directory whose recorded pid is dead", async () => {
    const ownerDir = defaultOwnerDir(root);
    await fse.ensureDir(ownerDir);
    // A pid that is not alive: find one > max typical pid and verify liveness false.
    let deadPid = 2_000_000_000;
    while (isProcessAlive(deadPid)) deadPid += 1;
    await fse.writeJson(path.join(ownerDir, "owner.json"), {
      version: 1,
      pid: deadPid,
      token: "stale-token",
      hostname: os.hostname(),
      startedAt: new Date(0).toISOString(),
    });
    const handle = await acquireDataRootOwnership(root);
    assert.equal(handle.isHeld(), true);
    await handle.release();
  });
});
