import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { simpleGit } from "simple-git";
import { GitPathConflictError, GitStateService } from "./git-state-service.js";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test", "git-state-service-test");

describe("GitStateService", () => {
  const userId = "test-git-user";
  let service: GitStateService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    service = new GitStateService(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("ensureRepo initializes git repo with .gitignore", async () => {
    await service.ensureRepo(userId);

    const userDir = path.join(TEST_DIR, userId);
    assert.ok(await fse.pathExists(path.join(userDir, ".git")));
    assert.ok(await fse.pathExists(path.join(userDir, ".gitignore")));

    const gitignoreContent = await fse.readFile(path.join(userDir, ".gitignore"), "utf-8");
    assert.ok(gitignoreContent.includes("traces/"));
    // chat-sessions/ is no longer in .gitignore — sessions are tracked in git
    assert.ok(!gitignoreContent.includes("chat-sessions/"));
  });

  it("ensureRepo is idempotent", async () => {
    await service.ensureRepo(userId);
    await service.ensureRepo(userId);

    const log = await service.getLog(userId);
    assert.equal(log.length, 1);
  });

  it("ensureRepo preserves custom ignore entries and excludes note runtime files", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);
    const gitignorePath = path.join(userDir, ".gitignore");
    const initialIgnore = await fse.readFile(gitignorePath, "utf8");
    await fse.writeFile(gitignorePath, `${initialIgnore}custom-cache/\n`, "utf8");
    await service.ensureRepo(userId);
    const updatedIgnore = await fse.readFile(gitignorePath, "utf8");
    assert.ok(updatedIgnore.includes("custom-cache/"));
    assert.ok(updatedIgnore.includes(".kw-notes/"));

    await fse.outputFile(path.join(userDir, ".kw-notes", "operations", "private.json"), "private");
    const { simpleGit } = await import("simple-git");
    const git = simpleGit(userDir);
    await assert.doesNotReject(git.raw(["check-ignore", "-q", ".kw-notes/operations/private.json"]));
    const status = await git.status();
    assert.ok(!status.not_added.some((file) => file.startsWith(".kw-notes/")));
  });

  it("ensureRepo untracks old note runtime files without deleting their local bytes", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);
    const gitignorePath = path.join(userDir, ".gitignore");
    await fse.writeFile(gitignorePath, "custom-cache/\n", "utf8");
    const runtimePath = path.join(userDir, ".kw-notes", "operations", "private.json");
    await fse.outputFile(runtimePath, "private runtime state");
    await fse.outputFile(path.join(userDir, "pending-user-change.json"), "keep staged");
    const { simpleGit } = await import("simple-git");
    const git = simpleGit(userDir);
    await git.add("-A");
    await git.commit("legacy note runtime state");
    await fse.writeFile(path.join(userDir, "pending-user-change.json"), "keep staged update");
    await git.add("pending-user-change.json");

    const reloadedService = new GitStateService(TEST_DIR);
    await reloadedService.ensureRepo(userId);

    assert.equal(await fse.readFile(runtimePath, "utf8"), "private runtime state");
    const tracked = await reloadedService.listFilesAtCommit(userId, "HEAD");
    assert.ok(!tracked.some((file) => file.startsWith(".kw-notes/")));
    const updatedIgnore = await fse.readFile(gitignorePath, "utf8");
    assert.ok(updatedIgnore.includes("custom-cache/"));
    assert.ok(updatedIgnore.includes(".kw-notes/"));
    const status = await git.status();
    assert.ok(status.staged.includes("pending-user-change.json"));
    assert.equal(await reloadedService.readFileAtCommit(userId, "HEAD", "pending-user-change.json"), "keep staged");
  });

  it("serializes Git writes from distinct service instances for the same repository", async () => {
    const order: string[] = [];
    let signalEntered!: () => void;
    const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
    let releaseFirst!: () => void;
    const firstHold = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const first = service.withRepositoryWriteLock(userId, async () => {
      order.push("first-enter");
      signalEntered();
      await firstHold;
      order.push("first-exit");
    });
    await entered;

    const otherService = new GitStateService(TEST_DIR);
    const second = otherService.withRepositoryWriteLock(userId, async () => { order.push("second-enter"); });
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(order, ["first-enter"]);
    releaseFirst();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["first-enter", "first-exit", "second-enter"]);
  });

  it("autoCommit creates a commit for new files", async () => {
    await service.ensureRepo(userId);

    const userDir = path.join(TEST_DIR, userId);
    await fse.writeJson(path.join(userDir, "map.json"), { id: "math" });

    const commit = await service.autoCommit(userId, "add map.json");

    assert.ok(commit.hash.length >= 7);
    assert.ok(commit.fullHash.length === 40);
    assert.equal(commit.message, "add map.json");
  });

  it("autoCommit returns HEAD when working tree is clean", async () => {
    await service.ensureRepo(userId);

    const userDir = path.join(TEST_DIR, userId);
    await fse.writeJson(path.join(userDir, "map.json"), { id: "math" });
    const commit1 = await service.autoCommit(userId, "add map.json");

    const commit2 = await service.autoCommit(userId, "no changes");
    assert.equal(commit1.hash, commit2.hash);
  });

  it("getLog returns commits in reverse chronological order", async () => {
    await service.ensureRepo(userId);

    const userDir = path.join(TEST_DIR, userId);
    await fse.writeJson(path.join(userDir, "a.json"), { v: 1 });
    await service.autoCommit(userId, "first");
    await fse.writeJson(path.join(userDir, "b.json"), { v: 2 });
    await service.autoCommit(userId, "second");

    const log = await service.getLog(userId);
    assert.ok(log.length >= 3); // initial + first + second
    assert.equal(log[0].message, "second");
    assert.equal(log[1].message, "first");
  });

  it("isDirty detects uncommitted changes", async () => {
    await service.ensureRepo(userId);

    assert.ok(!(await service.isDirty(userId)));

    const userDir = path.join(TEST_DIR, userId);
    await fse.writeJson(path.join(userDir, "new.json"), { data: 1 });

    assert.ok(await service.isDirty(userId));
  });

  it("diff returns unified diff between two commits", async () => {
    await service.ensureRepo(userId);

    const userDir = path.join(TEST_DIR, userId);
    await fse.writeJson(path.join(userDir, "data.json"), { value: 1 });
    const c1 = await service.autoCommit(userId, "v1");

    await fse.writeJson(path.join(userDir, "data.json"), { value: 2 });
    const c2 = await service.autoCommit(userId, "v2");

    const diff = await service.diff(userId, c1.fullHash, c2.fullHash);
    assert.ok(diff.includes("value"));
  });

  it("branch operations work correctly", async () => {
    await service.ensureRepo(userId);

    const userDir = path.join(TEST_DIR, userId);
    await fse.writeJson(path.join(userDir, "data.json"), { v: 1 });
    const c1 = await service.autoCommit(userId, "initial data");

    await service.createTestBranch(userId, "test_1", c1.fullHash);

    const branches = await service.listBranches(userId);
    assert.ok(branches.includes("test_1"));

    const current = await service.getCurrentBranch(userId);
    assert.equal(current, "test_1");

    // 切回主分支（main 或 master，取决于 git 配置），以便删除 test_1。
    // 不能硬编码 "master"——在 init.defaultBranch=main 的环境（如装了 Xcode CLT 的 Mac）上会 pathspec 不匹配。
    await service.checkoutBranch(userId, await service.getMainBranch(userId));
    await service.deleteBranch(userId, "test_1");

    const branchesAfter = await service.listBranches(userId);
    assert.ok(!branchesAfter.includes("test_1"));
  });

  it("deleteBranch rejects non-test_ branches", async () => {
    await service.ensureRepo(userId);
    await assert.rejects(
      () => service.deleteBranch(userId, "main"),
      { message: /Only test_ prefixed branches/ }
    );
  });

  it("readFileAtCommit reads file at a specific commit", async () => {
    await service.ensureRepo(userId);

    const userDir = path.join(TEST_DIR, userId);
    await fse.writeJson(path.join(userDir, "data.json"), { value: 42 });
    const commit = await service.autoCommit(userId, "add data");

    const content = await service.readFileAtCommit(userId, commit.fullHash, "data.json");
    assert.ok(content);
    const parsed = JSON.parse(content!);
    assert.equal(parsed.value, 42);
  });

  it("readFileAtCommit returns null for non-existent file", async () => {
    await service.ensureRepo(userId);
    const log = await service.getLog(userId);
    const result = await service.readFileAtCommit(userId, log[0].fullHash, "nonexistent.json");
    assert.equal(result, null);
  });

  it("readBufferAtCommit preserves binary bytes and rejects unsafe paths and oversized data", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);
    const assetPath = "nodes/note-one/assets/diagram.png";
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x0a]);
    await fse.ensureDir(path.dirname(path.join(userDir, assetPath)));
    await fse.writeFile(path.join(userDir, assetPath), bytes);
    const commit = await service.autoCommit(userId, "add binary note asset");

    assert.deepEqual(await service.readBufferAtCommit(userId, commit.fullHash, assetPath), bytes);
    assert.equal(await service.readBufferAtCommit(userId, commit.fullHash, assetPath, bytes.byteLength - 1), null);
    assert.equal(await service.readBufferAtCommit(userId, commit.fullHash, "../outside.png"), null);
    assert.equal(await service.readBufferAtCommit(userId, commit.fullHash, ".git/config"), null);
    assert.equal(await service.readBufferAtCommit(userId, "deadbeef", assetPath), null);
  });

  it("readBufferAtCommit reads blobs whose commit:path argument exceeds Windows MAX_PATH", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);
    // Long note node id + 64-hex asset name: passing `${commitHash}:${path}` to
    // `git show` hits Windows "Filename too long" (cwd + argument > 260 chars).
    const nodeId = `note-${"a".repeat(48)}`;
    const assetPath = `nodes/${nodeId}/assets/${"b".repeat(64)}.png`;
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    await fse.ensureDir(path.dirname(path.join(userDir, assetPath)));
    await fse.writeFile(path.join(userDir, assetPath), bytes);
    const commit = await service.autoCommit(userId, "add long-path note asset");

    assert.deepEqual(await service.readBufferAtCommit(userId, commit.fullHash, assetPath), bytes);
    assert.equal(await service.readBufferAtCommit(userId, commit.fullHash, assetPath, bytes.byteLength - 1), null);
  });

  it("grepFilesAtCommit lists matching files under a pathspec and returns empty when nothing matches", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);
    await fse.outputFile(path.join(userDir, "nodes", "note-one", "node.json"), JSON.stringify({ note_uid: "uid-aaa" }));
    await fse.outputFile(path.join(userDir, "nodes", "note-two", "node.json"), JSON.stringify({ note_uid: "uid-bbb" }));
    await fse.outputFile(path.join(userDir, "nodes", "note-two", "note.md"), "references uid-aaa\n");
    await fse.outputFile(path.join(userDir, "outside.json"), "uid-aaa\n");
    const commit = await service.autoCommit(userId, "add nodes for grep");

    const matches = await service.grepFilesAtCommit(userId, commit.fullHash, "uid-aaa");
    assert.deepEqual(matches.sort(), ["nodes/note-one/node.json", "nodes/note-two/note.md"]);
    assert.deepEqual(await service.grepFilesAtCommit(userId, commit.fullHash, "uid-missing"), []);
    assert.deepEqual(await service.grepFilesAtCommit(userId, "not-a-hash", "uid-aaa"), []);
    assert.deepEqual(await service.grepFilesAtCommit(userId, commit.fullHash, ""), []);
  });

  it("getHeadCommit resolves HEAD from git ref files for loose refs, packed refs, and detached HEAD", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);
    await fse.writeJson(path.join(userDir, "data.json"), { value: 1 });
    const first = await service.autoCommit(userId, "first commit");
    assert.deepEqual(await service.getHeadCommit(userId), first);

    // A commit created outside the service is not in the metadata cache yet.
    const git = simpleGit(userDir);
    await fse.writeFile(path.join(userDir, "data.json"), JSON.stringify({ value: 2 }), "utf8");
    await git.add("-A");
    await git.commit("external commit");
    const externalLog = (await git.log({ maxCount: 1 })).latest;
    assert.ok(externalLog);
    const external = await service.getHeadCommit(userId);
    assert.equal(external.fullHash, externalLog.hash);
    assert.equal(external.message, externalLog.message);

    // Packed refs: the loose ref file is gone and HEAD resolves via packed-refs.
    const branch = (await git.branchLocal()).current;
    await git.raw(["pack-refs", "--all", "--prune"]);
    assert.equal(await fse.pathExists(path.join(userDir, ".git", "refs", "heads", branch)), false);
    assert.deepEqual(await service.getHeadCommit(userId), external);

    // Detached HEAD stores the commit id directly in .git/HEAD.
    await git.raw(["checkout", "--detach", "HEAD"]);
    assert.deepEqual(await service.getHeadCommit(userId), external);

    // Resetting back reuses the cached metadata of the earlier commit.
    await git.raw(["reset", "--hard", first.fullHash]);
    assert.deepEqual(await service.getHeadCommit(userId), first);
  });

  it("getLogForPath follows note edits and returns parent and trailer message", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);
    const notePath = "nodes/note-one/note.md";
    await fse.outputFile(path.join(userDir, notePath), "first version\n");
    const first = await service.autoCommit(userId, "note-history: first\n\nNote-Source: manual\nNote-Uid: 67ed3562-4cc8-47fe-8c7a-7a6b44c87ced");
    await fse.writeFile(path.join(userDir, notePath), "second version\n");
    const second = await service.autoCommit(userId, "note-history: second\n\nNote-Source: manual");

    const history = await service.getLogForPath(userId, notePath);
    assert.equal(history.length, 2);
    assert.equal(history[0]?.fullHash, second.fullHash);
    assert.equal(history[0]?.message, "note-history: second\nNote-Source: manual");
    assert.deepEqual(history[0]?.parents, [first.fullHash]);
    assert.deepEqual(await service.getLogForPath(userId, "../outside"), []);
  });

  it("commitPathsIfAvailable rejects staged edits to protected paths without consuming unrelated staged changes", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);
    const git = simpleGit(userDir);
    await fse.outputFile(path.join(userDir, "notes", "note.md"), "base\n");
    await service.autoCommit(userId, "base note");
    await fse.writeFile(path.join(userDir, "notes", "note.md"), "staged note\n");
    await fse.outputFile(path.join(userDir, "other.txt"), "keep staged\n");
    await git.add(["notes/note.md", "other.txt"]);

    await assert.rejects(
      service.commitPathsIfAvailable(userId, "manual note", ["notes/note.md"]),
      GitPathConflictError,
    );
    assert.deepEqual((await git.status()).staged.sort(), ["notes/note.md", "other.txt"]);
  });

  // --- listFilesAtCommit ---

  it("listFilesAtCommit returns all tracked files at a commit", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);

    await fse.writeJson(path.join(userDir, "map.json"), { id: "root" });
    await fse.ensureDir(path.join(userDir, "nodes", "math"));
    await fse.writeJson(path.join(userDir, "nodes", "math", "node.json"), { id: "math" });
    const commit = await service.autoCommit(userId, "add map + node");

    const files = await service.listFilesAtCommit(userId, commit.fullHash);
    assert.ok(files.includes("map.json"));
    assert.ok(files.includes("nodes/math/node.json"));
  });

  it("listFilesAtCommit returns empty for non-existent commit", async () => {
    await service.ensureRepo(userId);
    const files = await service.listFilesAtCommit(userId, "0000000000000000000000000000000000000000");
    assert.deepEqual(files, []);
  });

  // --- config.json untracking ---

  it("ensureRepo untracks config.json from existing repo", async () => {
    // First init repo WITHOUT config.json in gitignore (old behavior)
    const userDir = path.join(TEST_DIR, userId);
    await fse.ensureDir(userDir);
    const { simpleGit } = await import("simple-git");
    const git = simpleGit(userDir);
    await git.init();
    await fse.writeFile(path.join(userDir, ".gitignore"), "traces/\n_trash/\nreplay-log.jsonl\n");
    await fse.writeJson(path.join(userDir, "config.json"), { api_key: "secret" });
    await fse.writeJson(path.join(userDir, "map.json"), { id: "root" });
    await git.add("-A");
    await git.commit("initial with config.json tracked");

    // Now call ensureRepo — should untrack config.json
    await service.ensureRepo(userId);

    // config.json should still exist on disk but not be tracked
    assert.ok(await fse.pathExists(path.join(userDir, "config.json")));
    const trackedFiles = await service.listFilesAtCommit(userId, "HEAD");
    assert.ok(!trackedFiles.includes("config.json"));

    // .gitignore should be updated to include config.json
    const gitignore = await fse.readFile(path.join(userDir, ".gitignore"), "utf-8");
    assert.ok(gitignore.includes("config.json"));
  });

  it("autoCommit does not stage config.json when it's in .gitignore", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);

    // Write config.json after repo init
    await fse.writeJson(path.join(userDir, "config.json"), { api_key: "secret123" });
    await fse.writeJson(path.join(userDir, "map.json"), { id: "root" });
    const commit = await service.autoCommit(userId, "add map");

    const files = await service.listFilesAtCommit(userId, commit.fullHash);
    assert.ok(!files.includes("config.json"));
    assert.ok(files.includes("map.json"));
  });

  // --- attachments/ untracking (chat-images bytes must not enter per-user git) ---

  it("ensureRepo puts attachments/ in .gitignore for a new repo", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);

    const gitignore = await fse.readFile(path.join(userDir, ".gitignore"), "utf-8");
    assert.ok(gitignore.includes("attachments/"), ".gitignore must exclude attachments/");
  });

  it("ensureRepo retro-applies attachments/ to an existing repo", async () => {
    const userDir = path.join(TEST_DIR, userId);
    await fse.ensureDir(userDir);

    // Simulate a repo created by an older version whose gitignore predates attachments/
    const { simpleGit } = await import("simple-git");
    const git = simpleGit(userDir);
    await git.init();
    await fse.writeFile(
      path.join(userDir, ".gitignore"),
      "traces/\ncache-stats/\n_trash/\nreplay-log.jsonl\nconfig.json\n",
    );
    await fse.writeJson(path.join(userDir, "map.json"), { id: "root" });
    await git.add("-A");
    await git.commit("initial (old gitignore)");

    await service.ensureRepo(userId);

    const gitignore = await fse.readFile(path.join(userDir, ".gitignore"), "utf-8");
    assert.ok(gitignore.includes("attachments/"), "existing repo must be upgraded in place");
  });

  it("autoCommit does not stage attachments/ bytes but still stages other files", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);

    // Raw image bytes as the chat-images feature would store them
    await fse.ensureDir(path.join(userDir, "attachments"));
    await fse.writeFile(path.join(userDir, "attachments", "att_0123456789abcdef.png"), "PNGDATA");
    await fse.writeJson(path.join(userDir, "map.json"), { id: "root" });

    const commit = await service.autoCommit(userId, "add map + image");
    const files = await service.listFilesAtCommit(userId, commit.fullHash);

    assert.ok(
      !files.some((f) => f.startsWith("attachments/")),
      `attachments/ must stay out of git, got: ${JSON.stringify(files)}`,
    );
    assert.ok(files.includes("map.json"), "unrelated files must still be committed");
  });

  it("ensureRepo is idempotent for the attachments/ entry (no duplicate append)", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);
    const first = await fse.readFile(path.join(userDir, ".gitignore"), "utf-8");

    await service.ensureRepo(userId);
    await service.ensureRepo(userId);

    const third = await fse.readFile(path.join(userDir, ".gitignore"), "utf-8");
    assert.equal(third, first, ".gitignore must be rewritten to the same content, not appended");
    assert.equal(
      third.split("\n").filter((l) => l === "attachments/").length,
      1,
      "attachments/ must appear exactly once",
    );
  });

  it("ensureRepo untracks already-committed attachments/ and keeps the files on disk", async () => {
    const userDir = path.join(TEST_DIR, userId);
    await fse.ensureDir(userDir);

    // Simulate the real regression: attachments/ bytes were committed before the
    // gitignore constant excluded them (the constant predates the chat-images feature).
    const { simpleGit } = await import("simple-git");
    const git = simpleGit(userDir);
    await git.init();
    await fse.writeFile(
      path.join(userDir, ".gitignore"),
      "traces/\ncache-stats/\n_trash/\nreplay-log.jsonl\nconfig.json\n",
    );
    await fse.ensureDir(path.join(userDir, "attachments"));
    await fse.writeFile(path.join(userDir, "attachments", "att_0123456789abcdef.png"), "PNGDATA");
    await git.add("-A");
    await git.commit("initial with attachments tracked");

    await service.ensureRepo(userId);

    // Files must survive on disk — untracking is `git rm --cached`, never a delete
    assert.ok(
      await fse.pathExists(path.join(userDir, "attachments", "att_0123456789abcdef.png")),
      "untracking must not delete the bytes",
    );

    const tracked = await service.listFilesAtCommit(userId, "HEAD");
    assert.ok(
      !tracked.some((f) => f.startsWith("attachments/")),
      `attachments/ must be untracked, got: ${JSON.stringify(tracked)}`,
    );

    const gitignore = await fse.readFile(path.join(userDir, ".gitignore"), "utf-8");
    assert.ok(gitignore.includes("attachments/"));
  });

  // --- restoreSnapshot ---

  it("restoreSnapshot reverts files to target commit and creates new commit", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);

    // Create 3 commits
    await fse.writeJson(path.join(userDir, "map.json"), { v: 1 });
    const c1 = await service.autoCommit(userId, "v1");

    await fse.writeJson(path.join(userDir, "map.json"), { v: 2 });
    await fse.ensureDir(path.join(userDir, "nodes", "new-node"));
    await fse.writeJson(path.join(userDir, "nodes", "new-node", "node.json"), { id: "new-node" });
    const c2 = await service.autoCommit(userId, "v2");

    await fse.writeJson(path.join(userDir, "map.json"), { v: 3 });
    const c3 = await service.autoCommit(userId, "v3");

    // Revert to c1
    const revertCommit = await service.restoreSnapshot(userId, c1.fullHash);

    // Verify: map.json content is back to { v: 1 }
    const mapContent = await fse.readJson(path.join(userDir, "map.json"));
    assert.equal(mapContent.v, 1);

    // Verify: new-node directory was deleted (not in c1)
    assert.ok(!(await fse.pathExists(path.join(userDir, "nodes", "new-node"))));

    // Verify: history is linear (all old commits still exist)
    const log = await service.getLog(userId, 10);
    assert.ok(log.length >= 4); // initial + v1 + v2 + v3 + revert
    assert.ok(log.some(c => c.message === "v1"));
    assert.ok(log.some(c => c.message === "v2"));
    assert.ok(log.some(c => c.message === "v3"));

    // Verify: revert commit is on top
    assert.equal(log[0].hash, revertCommit.hash);
  });

  it("restoreSnapshot keeps _version at CURRENT_DATA_VERSION", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);

    // Create map.json with _version = 1 (old version)
    await fse.writeJson(path.join(userDir, "map.json"), { id: "root", _version: 1 });
    const c1 = await service.autoCommit(userId, "v1-map");

    // Upgrade to _version = 2
    await fse.writeJson(path.join(userDir, "map.json"), { id: "root", _version: 2 });
    const c2 = await service.autoCommit(userId, "v2-map");

    // Revert to c1 (which had _version: 1)
    await service.restoreSnapshot(userId, c1.fullHash);

    // _version should be CURRENT_DATA_VERSION, not the old 1
    const mapContent = await fse.readJson(path.join(userDir, "map.json"));
    assert.equal(mapContent._version, CURRENT_DATA_VERSION);
  });

  it("restoreSnapshot does not restore config.json", async () => {
    // Set up a repo where config.json was NOT in gitignore initially
    const userDir = path.join(TEST_DIR, userId);
    await fse.ensureDir(userDir);
    const { simpleGit } = await import("simple-git");
    const git = simpleGit(userDir);
    await git.init();
    await fse.writeFile(path.join(userDir, ".gitignore"), "traces/\n_trash/\nreplay-log.jsonl\n");
    await fse.writeJson(path.join(userDir, "config.json"), { api_key: "old-key" });
    await fse.writeJson(path.join(userDir, "map.json"), { v: 1 });
    await git.add("-A");
    await git.commit("initial with config");

    // Now upgrade gitignore (which ensureRepo will do)
    await fse.writeJson(path.join(userDir, "config.json"), { api_key: "new-key" });
    await fse.writeJson(path.join(userDir, "map.json"), { v: 2 });
    await git.add("-A");
    await git.commit("updated config");

    // ensureRepo will untrack config.json
    await service.ensureRepo(userId);

    // Revert to first commit
    const log = await service.getLog(userId);
    const firstCommit = log[log.length - 1]; // oldest
    await service.restoreSnapshot(userId, firstCommit.fullHash);

    // config.json should still have "new-key" (not reverted to "old-key")
    const configContent = await fse.readJson(path.join(userDir, "config.json"));
    assert.equal(configContent.api_key, "new-key");
  });

  it("restoreSnapshot is no-op when target is HEAD", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);

    await fse.writeJson(path.join(userDir, "map.json"), { v: 1 });
    const head = await service.autoCommit(userId, "v1");

    const result = await service.restoreSnapshot(userId, head.fullHash);

    const log = await service.getLog(userId);
    // No new commit should be created
    const v1Commits = log.filter(c => c.message === "v1");
    assert.equal(v1Commits.length, 1);
  });

  // --- revertToCommit ---

  it("revertToCommit returns RevertResult with correct counts", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);

    await fse.writeJson(path.join(userDir, "map.json"), { v: 1 });
    const c1 = await service.autoCommit(userId, "v1");

    await fse.writeJson(path.join(userDir, "map.json"), { v: 2 });
    await service.autoCommit(userId, "v2");

    await fse.writeJson(path.join(userDir, "map.json"), { v: 3 });
    await service.autoCommit(userId, "v3");

    const result = await service.revertToCommit(userId, c1.fullHash);

    assert.ok(result.newCommit);
    assert.equal(result.revertedCommitCount, 2); // v2 + v3
    assert.ok(Array.isArray(result.warnings));
  });

  it("revertToCommit returns 0 count when target is HEAD", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);

    await fse.writeJson(path.join(userDir, "map.json"), { v: 1 });
    const head = await service.autoCommit(userId, "v1");

    const result = await service.revertToCommit(userId, head.fullHash);

    assert.equal(result.revertedCommitCount, 0);
    assert.ok(result.warnings.includes("目标版本已是当前版本，无需回退"));
  });

  it("can revert multiple times in sequence (time-travel)", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);

    await fse.writeJson(path.join(userDir, "map.json"), { v: 1 });
    const c1 = await service.autoCommit(userId, "v1");

    await fse.writeJson(path.join(userDir, "map.json"), { v: 2 });
    const c2 = await service.autoCommit(userId, "v2");

    await fse.writeJson(path.join(userDir, "map.json"), { v: 3 });
    await service.autoCommit(userId, "v3");

    // Revert to v1
    await service.revertToCommit(userId, c1.fullHash);
    let mapContent = await fse.readJson(path.join(userDir, "map.json"));
    assert.equal(mapContent.v, 1);

    // Now revert to v2 (from the original commit, still in history)
    await service.revertToCommit(userId, c2.fullHash);
    mapContent = await fse.readJson(path.join(userDir, "map.json"));
    assert.equal(mapContent.v, 2);

    // History should have many commits but be linear
    const log = await service.getLog(userId, 20);
    // All commits should be on one branch
    const branches = await service.listBranches(userId);
    assert.equal(branches.length, 1); // only main/master
  });

  // --- System constraint: _version never downgrades ---

  it("restoreSnapshot preserves _version in mastery.json (not just map.json and node.json)", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);

    // Create V2 data with mastery.json
    await fse.ensureDir(path.join(userDir, "nodes", "math"));
    await fse.writeJson(path.join(userDir, "map.json"), { id: "root", _version: 2, children: [] });
    await fse.writeJson(path.join(userDir, "nodes", "math", "node.json"), { id: "math", _version: 2, label: "Math", status: "unvisited", children: [] });
    await fse.writeJson(path.join(userDir, "nodes", "math", "mastery.json"), { _version: 2, mastery: "high" });
    const c1 = await service.autoCommit(userId, "v2-data");

    // Modify to V3-like data
    await fse.writeJson(path.join(userDir, "map.json"), { id: "root", _version: 3, children: [{ id: "math", label: "Math", ref: "nodes/math/node.json" }] });
    await fse.writeJson(path.join(userDir, "nodes", "math", "mastery.json"), { _version: 3, mastery: "low", quiz_count: 1, concepts: [] });
    await service.autoCommit(userId, "modified");

    // Revert to c1 (where mastery was "high")
    await service.restoreSnapshot(userId, c1.fullHash);

    // mastery.json _version must still be CURRENT_DATA_VERSION, not downgraded
    const masteryContent = await fse.readJson(path.join(userDir, "nodes", "math", "mastery.json"));
    assert.equal(masteryContent._version, CURRENT_DATA_VERSION, "mastery.json _version must not be downgraded during restoreSnapshot");
    // But the data value should be from the target commit
    assert.equal(masteryContent.mastery, "high");
  });

  it("restoreSnapshot excludes _orphan.json, _trash.json, _inbox.json from revert", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);

    // Setup: create a repo where _orphan.json etc. are NOT yet excluded
    // but ensureRepo's gitignore already excludes _trash/ (dir) but NOT these json files
    await fse.ensureDir(path.join(userDir, "nodes"));
    await fse.writeJson(path.join(userDir, "map.json"), { id: "root", _version: 2, children: [] });
    await fse.writeJson(path.join(userDir, "nodes", "_orphan.json"), { entries: [{ id: "old-orphan", reason: "test" }] });
    await fse.writeJson(path.join(userDir, "nodes", "_trash.json"), { entries: [{ id: "old-trash", label: "deleted" }] });
    await fse.writeJson(path.join(userDir, "nodes", "_inbox.json"), { entries: [{ id: "old-inbox", label: "pending" }] });
    const c1 = await service.autoCommit(userId, "with derived metadata");

    // Modify everything
    await fse.writeJson(path.join(userDir, "nodes", "_orphan.json"), { entries: [] });
    await fse.writeJson(path.join(userDir, "nodes", "_trash.json"), { entries: [] });
    await fse.writeJson(path.join(userDir, "nodes", "_inbox.json"), { entries: [] });
    await fse.writeJson(path.join(userDir, "map.json"), { id: "root", _version: 2, children: [{ id: "x", label: "X", ref: "" }] });
    await service.autoCommit(userId, "modified");

    // Revert to c1 — these derived metadata files should NOT be reverted to their old values
    await service.restoreSnapshot(userId, c1.fullHash);

    // map.json should be reverted (data from c1)
    const mapContent = await fse.readJson(path.join(userDir, "map.json"));
    assert.deepEqual(mapContent.children, [], "map.json should be reverted to c1 state");

    // _orphan.json, _trash.json, _inbox.json were excluded from the targetFileSet,
    // so they won't be written from c1. But they exist in current HEAD, so they get
    // deleted as part of filesToDelete (present in current but not in target set).
    // This is correct: derived metadata should NOT persist across reverts.
    // They may not exist on disk after revert, which is fine — they are ephemeral.
    const orphanExists = await fse.pathExists(path.join(userDir, "nodes", "_orphan.json"));
    assert.ok(!orphanExists, "_orphan.json should be removed during revert (not restored from history)");
  });

  it("restoreSnapshot keeps _version at CURRENT_DATA_VERSION even when target commit has lower version", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);

    // Simulate V1 data (no _version field)
    await fse.ensureDir(path.join(userDir, "nodes", "physics"));
    await fse.writeJson(path.join(userDir, "map.json"), { id: "root", children: [{ id: "physics", label: "Physics", ref: "nodes/physics/node.json" }] });
    await fse.writeJson(path.join(userDir, "nodes", "physics", "node.json"), { id: "physics", label: "Physics", status: "unvisited", children: [] });
    await fse.writeJson(path.join(userDir, "nodes", "physics", "mastery.json"), { mastery: "medium" });
    const c1 = await service.autoCommit(userId, "v1-data");

    // Upgrade to V2
    const { CURRENT_DATA_VERSION } = await import("@knowledge-world/shared");
    await fse.writeJson(path.join(userDir, "map.json"), { id: "root", _version: CURRENT_DATA_VERSION, children: [{ id: "physics", label: "Physics", ref: "nodes/physics/node.json" }] });
    await fse.writeJson(path.join(userDir, "nodes", "physics", "node.json"), { id: "physics", label: "Physics", status: "unvisited", children: [], _version: CURRENT_DATA_VERSION });
    await fse.writeJson(path.join(userDir, "nodes", "physics", "mastery.json"), { _version: CURRENT_DATA_VERSION, mastery: "high" });
    await service.autoCommit(userId, "v2-data");

    // Revert to V1 commit
    await service.restoreSnapshot(userId, c1.fullHash);

    // All _version fields must be at CURRENT_DATA_VERSION
    const mapContent = await fse.readJson(path.join(userDir, "map.json"));
    assert.equal(mapContent._version, CURRENT_DATA_VERSION, "map.json _version must stay at CURRENT_DATA_VERSION");

    const nodeContent = await fse.readJson(path.join(userDir, "nodes", "physics", "node.json"));
    assert.equal(nodeContent._version, CURRENT_DATA_VERSION, "node.json _version must stay at CURRENT_DATA_VERSION");

    const masteryContent = await fse.readJson(path.join(userDir, "nodes", "physics", "mastery.json"));
    assert.equal(masteryContent._version, CURRENT_DATA_VERSION, "mastery.json _version must stay at CURRENT_DATA_VERSION");
  });

  it("revert to single commit (HEAD) returns count 0 and warning", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);

    await fse.writeJson(path.join(userDir, "map.json"), { v: 1 });
    const head = await service.autoCommit(userId, "only commit");

    const result = await service.revertToCommit(userId, head.fullHash);
    assert.equal(result.revertedCommitCount, 0);
    assert.ok(result.warnings.length > 0, "should warn that target is already HEAD");
  });

  it("revert to non-existent commit throws error", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);

    await fse.writeJson(path.join(userDir, "map.json"), { v: 1 });
    await service.autoCommit(userId, "commit");

    try {
      await service.revertToCommit(userId, "0000000000000000000000000000000000000000");
      assert.fail("should have thrown");
    } catch (err) {
      assert.ok(err instanceof Error, "should throw an Error");
    }
  });

  it("restoreSnapshot does not restore config.json even when it was tracked in old commits", async () => {
    await service.ensureRepo(userId);
    const userDir = path.join(TEST_DIR, userId);

    // Manually create a repo where config.json was tracked (pre-feature state)
    const { simpleGit } = await import("simple-git");
    const git = simpleGit(userDir);
    await git.init();
    await fse.writeFile(path.join(userDir, ".gitignore"), "traces/\n_trash/\nreplay-log.jsonl\n");
    await fse.writeJson(path.join(userDir, "config.json"), { api_key: "secret-old" });
    await fse.writeJson(path.join(userDir, "map.json"), { v: 1 });
    await git.add("-A");
    await git.commit("initial with config");

    // Now untrack config.json via ensureRepo
    await fse.writeJson(path.join(userDir, "config.json"), { api_key: "secret-new" });
    await fse.writeJson(path.join(userDir, "map.json"), { v: 2 });
    await git.add("-A");
    await git.commit("updated config");

    await service.ensureRepo(userId);

    // Revert to the first commit
    const log = await service.getLog(userId);
    const firstCommit = log[log.length - 1];
    await service.restoreSnapshot(userId, firstCommit.fullHash);

    // config.json must not be reverted to secret-old
    const configContent = await fse.readJson(path.join(userDir, "config.json"));
    assert.equal(configContent.api_key, "secret-new", "config.json must not be reverted even if tracked in old commits");
  });
});
