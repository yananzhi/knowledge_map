import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  gitWorkspaceGateState,
  withGitWorkspaceGate,
} from "./git-workspace-gate.js";
import { LockAcquireTimeoutError } from "./write-lock.js";

const REPO_A = path.join(process.cwd(), "data-test-git-gate-repo-a");
const REPO_B = path.join(process.cwd(), "data-test-git-gate-repo-b");

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("Git workspace gate (bounded exclusive gate)", () => {
  it("serializes the same repository and times out a bounded waiter", async () => {
    const firstEntered = deferred();
    const releaseFirst = deferred();
    const first = withGitWorkspaceGate(REPO_A, async () => {
      firstEntered.resolve();
      await releaseFirst.promise;
      return "first";
    });
    await firstEntered.promise;
    assert.deepEqual(gitWorkspaceGateState(REPO_A), { held: true, queueLength: 0 });
    await assert.rejects(
      withGitWorkspaceGate(REPO_A, async () => "second", { timeoutMs: 25 }),
      (err: unknown) => err instanceof LockAcquireTimeoutError,
    );
    releaseFirst.resolve();
    assert.equal(await first, "first");
    assert.deepEqual(gitWorkspaceGateState(REPO_A), { held: false, queueLength: 0 });
    assert.equal(await withGitWorkspaceGate(REPO_A, async () => "after"), "after");
  });

  it("does not contend across different repositories", async () => {
    const releaseA = deferred();
    const enteredA = deferred();
    const a = withGitWorkspaceGate(REPO_A, async () => {
      enteredA.resolve();
      await releaseA.promise;
      return "a";
    });
    await enteredA.promise;
    const b = await withGitWorkspaceGate(REPO_B, async () => "b");
    assert.equal(b, "b");
    assert.equal(gitWorkspaceGateState(REPO_B).held, false);
    assert.equal(gitWorkspaceGateState(REPO_A).held, true);
    releaseA.resolve();
    assert.equal(await a, "a");
  });

  it("is reentrant per async flow so revert callbacks can call Git helpers", async () => {
    const value = await withGitWorkspaceGate(REPO_A, async () => {
      assert.equal(gitWorkspaceGateState(REPO_A).held, true);
      return withGitWorkspaceGate(REPO_A, async () => "inner");
    });
    assert.equal(value, "inner");
    assert.equal(gitWorkspaceGateState(REPO_A).held, false);
  });
});
