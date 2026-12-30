import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { simpleGit, type SimpleGit } from "simple-git";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { logWarn, logError } from "./logger.js";
import type { MapWriteLock } from "./concurrency/write-lock.js";
import { withGitWorkspaceGate } from "./concurrency/git-workspace-gate.js";
import {
  runFileTransaction,
  type TransactionHooks,
} from "./concurrency/journal.js";
import { getMapRevision } from "./concurrency/runtime-state.js";
import {
  clearSatisfiedPendingSnapshots,
  recordPendingSnapshot,
} from "./git-pending-snapshots.js";

export interface GitCommitInfo {
  hash: string;
  fullHash: string;
  message: string;
  timestamp: string;
}

export interface GitPathCommitInfo extends GitCommitInfo {
  readonly parents: readonly string[];
}

export interface GitRepositoryWriteSession {
  ensureRepo(): Promise<void>;
  commitPaths(message: string, paths: readonly string[]): Promise<GitCommitInfo>;
  autoCommit(message: string): Promise<GitCommitInfo>;
}

export class GitPathConflictError extends Error {
  constructor(readonly paths: readonly string[]) {
    super(`Git index already contains changes for protected paths: ${paths.join(", ")}`);
    this.name = "GitPathConflictError";
  }
}

/** Git revision 形状白名单（sha1 短/长哈希）；拒绝以 `-` 开头的选项式输入。 */
const COMMIT_HASH_RE = /^[0-9a-f]{4,64}$/i;

export function isValidCommitHash(hash: string): boolean {
  return COMMIT_HASH_RE.test(hash);
}

const GITIGNORE_CONTENT = `traces/
cache-stats/
_trash/
replay-log.jsonl
config.json
attachments/
.kw-notes/
`;
const COMMIT_LOCKS_BY_REPOSITORY = new Map<string, Promise<void>>();

function normalizeRepositoryPath(repositoryPath: string): string {
  const resolved = path.resolve(repositoryPath);
  return process.platform === "win32" ? resolved.toLocaleLowerCase("en-US") : resolved;
}

const FULL_COMMIT_HASH_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const HEAD_COMMIT_INFO_CACHE = new Map<string, GitCommitInfo>();
const HEAD_COMMIT_INFO_CACHE_LIMIT = 500;

function headCommitCacheKey(userDir: string, fullHash: string): string {
  return `${normalizeRepositoryPath(userDir)}\0${fullHash.toLowerCase()}`;
}

function rememberHeadCommitInfo(userDir: string, commit: GitCommitInfo): void {
  const key = headCommitCacheKey(userDir, commit.fullHash);
  if (!HEAD_COMMIT_INFO_CACHE.has(key) && HEAD_COMMIT_INFO_CACHE.size >= HEAD_COMMIT_INFO_CACHE_LIMIT) {
    const oldestKey = HEAD_COMMIT_INFO_CACHE.keys().next().value;
    if (oldestKey !== undefined) HEAD_COMMIT_INFO_CACHE.delete(oldestKey);
  }
  HEAD_COMMIT_INFO_CACHE.set(key, commit);
}

/**
 * Resolve HEAD's commit id from the repository files without spawning git.
 * Returns null for layouts we do not parse (missing HEAD, reftable, symref
 * chains); callers fall back to `git log`.
 */
async function readHeadCommitHashFromFiles(userDir: string): Promise<string | null> {
  try {
    let gitDir = path.join(userDir, ".git");
    const gitEntry = await fse.stat(gitDir).catch(() => null);
    if (!gitEntry) return null;
    if (gitEntry.isFile()) {
      const pointer = (await fse.readFile(gitDir, "utf8")).trim();
      const match = /^gitdir:\s*(.+)$/.exec(pointer);
      if (!match?.[1]) return null;
      gitDir = path.resolve(userDir, match[1].trim());
    }
    const head = (await fse.readFile(path.join(gitDir, "HEAD"), "utf8")).trim();
    if (FULL_COMMIT_HASH_RE.test(head)) return head.toLowerCase();
    const symbolic = /^ref:\s*(refs\/.+)$/.exec(head);
    if (!symbolic?.[1]) return null;
    const refName = symbolic[1].trim();
    if (!refName.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..")) return null;
    const loose = await fse.readFile(path.join(gitDir, ...refName.split("/")), "utf8").catch(() => null);
    if (loose !== null) {
      const hash = loose.trim();
      return FULL_COMMIT_HASH_RE.test(hash) ? hash.toLowerCase() : null;
    }
    const packed = await fse.readFile(path.join(gitDir, "packed-refs"), "utf8").catch(() => null);
    if (packed === null) return null;
    for (const line of packed.split(/\r?\n/)) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const space = line.indexOf(" ");
      if (space <= 0 || line.slice(space + 1).trim() !== refName) continue;
      const hash = line.slice(0, space).trim();
      return FULL_COMMIT_HASH_RE.test(hash) ? hash.toLowerCase() : null;
    }
    return null;
  } catch {
    return null;
  }
}

function runGitCommand(
  workingDirectory: string,
  args: readonly string[],
  extraEnvironment: Readonly<Record<string, string>> = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...args], {
      cwd: workingDirectory,
      env: { ...process.env, ...extraEnvironment },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout).toString("utf8").trim());
        return;
      }
      reject(new Error(`git ${args[0] ?? "command"} failed (${code ?? signal ?? "unknown"}): ${Buffer.concat(stderr).toString("utf8").trim()}`));
    });
  });
}

function runGitBufferCommand(
  workingDirectory: string,
  args: readonly string[],
  maxBytes: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...args], {
      cwd: workingDirectory,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let byteLength = 0;
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(error);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      byteLength += chunk.byteLength;
      if (byteLength > maxBytes) {
        fail(new Error(`git ${args[0] ?? "command"} output exceeds the ${maxBytes}-byte limit`));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", fail);
    child.once("close", (code, signal) => {
      if (settled) return;
      if (code === 0) {
        settled = true;
        resolve(Buffer.concat(stdout));
        return;
      }
      settled = true;
      reject(new Error(`git ${args[0] ?? "command"} failed (${code ?? signal ?? "unknown"}): ${Buffer.concat(stderr).toString("utf8").trim()}`));
    });
  });
}

function mergeRequiredGitignoreEntries(current: string): string {
  const currentLines = current.split(/\r?\n/);
  const knownEntries = new Set(currentLines.map((line) => line.trim()).filter(Boolean));
  const missingEntries = GITIGNORE_CONTENT.split("\n").filter((line) => line && !knownEntries.has(line));
  const prefix = current.replace(/\s+$/, "");
  return [...(prefix ? [prefix] : []), ...missingEntries].join("\n") + "\n";
}

export class GitStateService {
  private dataDir: string;
  private gitInstances: Map<string, SimpleGit> = new Map();
  /** Cached result of git availability check. null = not yet checked. */
  private _gitAvailable: boolean | null = null;
  private readonly transactionHooks?: TransactionHooks;

  constructor(dataDir: string, opts?: { transactionHooks?: TransactionHooks }) {
    this.dataDir = dataDir;
    this.transactionHooks = opts?.transactionHooks;
  }

  private userDir(userId: string): string {
    return path.join(this.dataDir, userId);
  }

  private getGit(userId: string): SimpleGit {
    let git = this.gitInstances.get(userId);
    if (!git) {
      const userDir = this.userDir(userId);
      git = simpleGit(userDir);
      this.gitInstances.set(userId, git);
    }
    return git;
  }

  /** Check if git is installed and available on the system PATH.
   *  Result is cached after the first check — git availability does not change
   *  during the lifetime of a server process (installing git requires an app restart). */
  async isGitAvailable(): Promise<boolean> {
    if (this._gitAvailable === true) return true;
    try {
      const version = await simpleGit().version();
      this._gitAvailable = version.installed ? true : null;
      return version.installed;
    } catch (err) {
      // A failed probe is not cached: Git may be installed or restored later.
      logWarn("git-state-service: isGitAvailable — git not available (graceful degradation)", { err: err instanceof Error ? err.message : String(err) });
      this._gitAvailable = null;
      return false;
    }
  }

  /** Auto-commit if git is available; silently skip otherwise.
   *  Returns null when git is unavailable (caller should treat as "no snapshot taken").
   *  This enables graceful degradation: core features (chat, edit, import) work
   *  without git, only version-history snapshots are skipped. */
  async autoCommitIfAvailable(userId: string, message: string): Promise<GitCommitInfo | null> {
    if (!(await this.isGitAvailable())) return null;
    const requestedRevision = getMapRevision(this.userDir(userId));
    try {
      const commit = await withGitWorkspaceGate(this.userDir(userId), () =>
        this.withCommitLock(userId, async () => {
          await this.ensureRepoUnlocked(userId);
          return this.autoCommitUnlocked(userId, message);
        }),
      );
      const capturedRevision = getMapRevision(this.userDir(userId));
      await clearSatisfiedPendingSnapshots(this.dataDir, userId, capturedRevision).catch(
        (err: unknown) => {
          logWarn("git-state-service: clearing pending snapshots failed (non-critical)", {
            userId,
            err: err instanceof Error ? err.message : String(err),
          });
        },
      );
      return commit;
    } catch (err) {
      await recordPendingSnapshot(this.dataDir, {
        userId,
        message,
        error: err instanceof Error ? err.message : String(err),
        requestedRevision,
      }).catch((recordErr: unknown) => {
        logWarn("git-state-service: recording pending snapshot failed", {
          userId,
          err: recordErr instanceof Error ? recordErr.message : String(recordErr),
        });
      });
      throw err;
    }
  }

  /**
   * 只提交指定路径（I05.2 待补快照用）。
   *
   * - Git 不可用返回 null（调用方据此记录待补）；
   * - 路径集合没有实际变更时返回 HEAD，不创建空提交；
   * - 用 `git commit -- <paths>` 限定提交范围，避免夹带工作树里其它未提交改动。
   */
  async commitPathsIfAvailable(
    userId: string,
    message: string,
    paths: readonly string[],
  ): Promise<GitCommitInfo | null> {
    if (!(await this.isGitAvailable())) return null;
    if (paths.length === 0) return this.getHeadCommit(userId).catch(() => null);
    return this.withRepositoryWriteLock(userId, async (session) => {
      await session.ensureRepo();
      return session.commitPaths(message, paths);
    });
  }

  /**
   * 列出两个提交之间变更的文件（相对仓库根）。失败返回空数组（诊断用途）。
   *
   * 两个 revision 会拼成单个 `from..to` 参数交给 git，因此必须先校验形状：
   * 否则 `--output=<file>` 这类"哈希"会被 git 当成选项（而不是 revision）。
   */
  async listChangedFiles(
    userId: string,
    fromHash: string,
    toHash: string,
  ): Promise<string[]> {
    if (!COMMIT_HASH_RE.test(fromHash) || !COMMIT_HASH_RE.test(toHash)) {
      logWarn("git-state-service: listChangedFiles — 非法 commit 引用，跳过", {
        userId,
        fromHash,
        toHash,
      });
      return [];
    }
    const git = this.getGit(userId);
    try {
      const output = await git.raw(["diff", "--name-only", `${fromHash}..${toHash}`]);
      return output
        .trim()
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
    } catch (err) {
      logWarn("git-state-service: listChangedFiles failed", {
        userId,
        fromHash,
        toHash,
        err: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  /** Serialize all Git mutations for the same repository across service instances. */
  private withCommitLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const lockKey = normalizeRepositoryPath(this.userDir(userId));
    const previous = COMMIT_LOCKS_BY_REPOSITORY.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    COMMIT_LOCKS_BY_REPOSITORY.set(lockKey, next);
    return previous
      .then(fn)
      .catch((error: unknown) => {
        logWarn("git-state-service: withCommitLock fn errored; releasing commit lock", {
          userId,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      })
      .finally(() => {
        release();
        if (COMMIT_LOCKS_BY_REPOSITORY.get(lockKey) === next) COMMIT_LOCKS_BY_REPOSITORY.delete(lockKey);
      });
  }

  /** Use only after taking the map write lock; session operations stay under one Git lock. */
  async withRepositoryWriteLock<T>(
    userId: string,
    fn: (session: GitRepositoryWriteSession) => Promise<T>,
  ): Promise<T> {
    return withGitWorkspaceGate(this.userDir(userId), () =>
      this.withCommitLock(userId, () => fn({
        ensureRepo: () => this.ensureRepoUnlocked(userId),
        commitPaths: (message, paths) => this.commitPathsUnlocked(userId, message, paths),
        autoCommit: (message) => this.autoCommitUnlocked(userId, message),
      })),
    );
  }

  private async commitPathsUnlocked(
    userId: string,
    message: string,
    paths: readonly string[],
  ): Promise<GitCommitInfo> {
    const uniquePaths = [...new Set(paths)];
    if (uniquePaths.some((repositoryPath) => !isSafeRepositoryPath(repositoryPath) || isPrivateRepositoryPath(repositoryPath))) {
      throw new Error("git-state-service: refusing an unsafe or private commit path");
    }
    if (uniquePaths.length === 0) return this.getHeadCommit(userId);

    const git = this.getGit(userId);
    const stagedBefore = (await git.raw(["diff", "--cached", "--name-only", "-z", "--", ...uniquePaths]))
      .split("\0")
      .filter(Boolean);
    if (stagedBefore.length > 0) throw new GitPathConflictError(stagedBefore);

    await git.add(["-A", "--", ...uniquePaths]);
    const stagedAfter = await git.raw(["diff", "--cached", "--name-only", "--", ...uniquePaths]);
    if (stagedAfter.trim() === "") return this.getHeadCommit(userId);
    await git.commit(message, uniquePaths);
    return this.getHeadCommit(userId);
  }

  async ensureRepo(userId: string): Promise<void> {
    await this.withRepositoryWriteLock(userId, (session) => session.ensureRepo());
  }

  private async ensureRepoUnlocked(userId: string): Promise<void> {
    const userDir = this.userDir(userId);
    await fse.ensureDir(userDir);

    const gitDir = path.join(userDir, ".git");
    const exists = await fse.pathExists(gitDir);

    if (!exists) {
      const git = this.getGit(userId);
      await git.init();

      const gitignorePath = path.join(userDir, ".gitignore");
      const currentGitignore = await fse.readFile(gitignorePath, "utf-8").catch(() => "");
      await fse.writeFile(gitignorePath, mergeRequiredGitignoreEntries(currentGitignore), "utf8");

      // Initial commit — if no files yet, create a placeholder
      const status = await git.status();
      if (status.not_added.length > 0 || status.created.length > 0 || status.modified.length > 0) {
        await git.add("-A");
        await git.commit("initial: repo initialized");
      } else {
        // Empty repo — create a dummy file so we have an initial commit
        const markerPath = path.join(userDir, ".gitkeep");
        await fse.writeFile(markerPath, "");
        await git.add(".gitkeep");
        await git.commit("initial: repo initialized");
      }
    } else {
      const git = this.getGit(userId);
      const gitignorePath = path.join(userDir, ".gitignore");
      const currentGitignore = await fse.readFile(gitignorePath, "utf-8").catch(() => "");
      const updatedGitignore = mergeRequiredGitignoreEntries(currentGitignore);
      if (currentGitignore !== updatedGitignore) {
        await fse.writeFile(gitignorePath, updatedGitignore, "utf8");
      }

      // Existing repo: ensure config.json is untracked (may have been tracked before .gitignore excluded it)
      try {
        await this.untrackPathInOwnCommit(userId, "config.json", "untrack: remove config.json from git tracking");
      } catch (err) {
        // config.json was not tracked — no action needed
        logWarn("git-state-service: ensureRepo — config.json not tracked (skip untrack)", { userId, err: err instanceof Error ? err.message : String(err) });
      }

      // Older repositories may have tracked private note operations before they were excluded.
      try {
        await this.untrackPathInOwnCommit(userId, ".kw-notes", "untrack: remove private note runtime state from git");
      } catch (err) {
        logWarn("git-state-service: ensureRepo: .kw-notes not tracked (skip untrack)", {
          userId, err: err instanceof Error ? err.message : String(err),
        });
      }

      // Same treatment for attachments/: the chat-images feature (2026-09) started
      // storing raw image bytes there, but this .gitignore constant predates it — so
      // existing repos may already have those bytes committed. Untracking stops future
      // growth; the working-tree files are never deleted by this (only `git rm --cached`).
      try {
        await this.untrackPathInOwnCommit(userId, "attachments", "untrack: remove attachments/ from git tracking");
      } catch (err) {
        // attachments/ was not tracked (or absent) — no action needed
        logWarn("git-state-service: ensureRepo — attachments not tracked (skip untrack)", { userId, err: err instanceof Error ? err.message : String(err) });
      }

    }
  }

  private async untrackPathInOwnCommit(userId: string, relativePath: string, message: string): Promise<void> {
    const userDir = this.userDir(userId);
    const temporaryIndex = path.join(userDir, ".git", `kw-index-${randomUUID()}`);
    const environment = { GIT_INDEX_FILE: temporaryIndex };
    try {
      const head = await runGitCommand(userDir, ["rev-parse", "--verify", "HEAD"]).catch(() => null);
      if (!head) return;
      await runGitCommand(userDir, ["read-tree", head], environment);
      await runGitCommand(
        userDir,
        ["rm", "--cached", "--force", "--ignore-unmatch", "-r", "--", relativePath],
        environment,
      );
      const tree = await runGitCommand(userDir, ["write-tree"], environment);
      const headTree = await runGitCommand(userDir, ["rev-parse", `${head}^{tree}`]);
      if (tree === headTree) return;
      const commit = await runGitCommand(userDir, ["commit-tree", tree, "-p", head, "-m", message], environment);
      await runGitCommand(userDir, ["update-ref", "HEAD", commit, head]);
      await this.getGit(userId).raw(["rm", "--cached", "--force", "--ignore-unmatch", "-r", "--", relativePath]);
    } finally {
      await fse.remove(temporaryIndex).catch(() => undefined);
    }
  }

  async autoCommit(userId: string, message: string): Promise<GitCommitInfo> {
    return this.withRepositoryWriteLock(userId, (session) => session.autoCommit(message));
  }

  private async autoCommitUnlocked(userId: string, message: string): Promise<GitCommitInfo> {
    const git = this.getGit(userId);
    const status = await git.status();
    const hasChanges = status.not_added.length > 0
      || status.created.length > 0
      || status.modified.length > 0
      || status.deleted.length > 0
      || status.staged.length > 0;
    if (hasChanges) {
      await git.add("-A");
      await git.commit(message);
    }
    return this.getHeadCommit(userId);
  }

  async getHeadCommit(userId: string): Promise<GitCommitInfo> {
    const userDir = this.userDir(userId);
    // HEAD rarely moves between reads, and each `git log` spawn costs ~80ms on
    // Windows. Resolve the current commit id from ref files first and reuse the
    // immutable commit metadata cached for that id; unknown ids fall through to git.
    const headHash = await readHeadCommitHashFromFiles(userDir);
    if (headHash) {
      const cached = HEAD_COMMIT_INFO_CACHE.get(headCommitCacheKey(userDir, headHash));
      if (cached) return cached;
    }
    const git = this.getGit(userId);
    const log = await git.log({ maxCount: 1 });
    if (!log.latest) {
      throw new Error(`No commits found for user ${userId}`);
    }
    const commit: GitCommitInfo = {
      hash: log.latest.hash.substring(0, 7),
      fullHash: log.latest.hash,
      message: log.latest.message,
      timestamp: log.latest.date,
    };
    rememberHeadCommitInfo(userDir, commit);
    return commit;
  }

  async isDirty(userId: string): Promise<boolean> {
    const git = this.getGit(userId);
    const status = await git.status();
    return status.not_added.length > 0
      || status.created.length > 0
      || status.modified.length > 0
      || status.deleted.length > 0
      || status.staged.length > 0;
  }

  async getLog(userId: string, maxCount: number = 50): Promise<GitCommitInfo[]> {
    const git = this.getGit(userId);
    const log = await git.log({ maxCount });
    return log.all.map((entry) => ({
      hash: entry.hash.substring(0, 7),
      fullHash: entry.hash,
      message: entry.message,
      timestamp: entry.date,
    }));
  }

  async getLogForPath(
    userId: string,
    repositoryPath: string,
    maxCount = 100_000,
    followRenames = true,
  ): Promise<GitPathCommitInfo[]> {
    if (!isSafeRepositoryPath(repositoryPath) || !Number.isSafeInteger(maxCount) || maxCount < 1) return [];
    try {
      const args = ["log", "--max-count=" + maxCount, "--format=%H%x00%P%x00%aI%x00%s%x00%b%x1e"];
      if (followRenames) args.push("--follow");
      args.push("--", repositoryPath);
      const output = await this.getGit(userId).raw(args);
      return parseGitLogRecords(output);
    } catch (error) {
      logWarn("git-state-service: getLogForPath failed", {
        userId,
        repositoryPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  /** Commits whose message contains a fixed trailer (e.g. `Note-Uid: <uuid>`). */
  async getLogForGrep(
    userId: string,
    needle: string,
    maxCount = 100_000,
  ): Promise<GitPathCommitInfo[]> {
    if (!needle || needle.includes("\0") || !Number.isSafeInteger(maxCount) || maxCount < 1) return [];
    try {
      const output = await this.getGit(userId).raw([
        "log",
        `--max-count=${maxCount}`,
        "--fixed-strings",
        `--grep=${needle}`,
        "--format=%H%x00%P%x00%aI%x00%s%x00%b%x1e",
        "HEAD",
      ]);
      return parseGitLogRecords(output);
    } catch (error) {
      logWarn("git-state-service: getLogForGrep failed", {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  /** Commits where a fixed string was added or removed (git log -S). */
  async getLogForString(
    userId: string,
    needle: string,
    maxCount = 200,
  ): Promise<GitPathCommitInfo[]> {
    if (!needle || needle.includes("\0") || !Number.isSafeInteger(maxCount) || maxCount < 1) return [];
    try {
      const output = await this.getGit(userId).raw([
        "log",
        "--all",
        `--max-count=${maxCount}`,
        `-S${needle}`,
        "--format=%H%x00%P%x00%aI%x00%s%x00%b%x1e",
        "--",
        "nodes",
      ]);
      return parseGitLogRecords(output);
    } catch (error) {
      logWarn("git-state-service: getLogForString failed", {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  /**
   * Paths of files in a commit whose content contains a fixed string (single
   * `git grep -l` spawn). No match is an empty result, not an error.
   */
  async grepFilesAtCommit(
    userId: string,
    commitHash: string,
    needle: string,
    pathspec = "nodes",
  ): Promise<string[]> {
    if (!isValidCommitHash(commitHash) || !needle || needle.includes("\0") || !isSafeRepositoryPath(pathspec)) return [];
    try {
      const output = await this.getGit(userId).raw([
        "grep",
        "-l",
        "-F",
        "-e",
        needle,
        commitHash,
        "--",
        pathspec,
      ]);
      return output
        .split("\n")
        .map((line) => {
          const separator = line.indexOf(":");
          return separator >= 0 ? line.slice(separator + 1) : line;
        })
        .filter((filePath) => filePath.length > 0);
    } catch (error) {
      logWarn("git-state-service: grepFilesAtCommit failed", {
        userId,
        commitHash,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  async diff(userId: string, fromHash: string, toHash: string): Promise<string> {
    const git = this.getGit(userId);
    return git.diff([fromHash, toHash]);
  }

  async resetToCommit(userId: string, commitHash: string): Promise<void> {
    const git = this.getGit(userId);
    await withGitWorkspaceGate(this.userDir(userId), () =>
      this.withCommitLock(userId, async () => {
        await git.reset(["--hard", commitHash]);
      }),
    );
  }

  async createTestBranch(userId: string, branchName: string, fromCommitHash: string): Promise<void> {
    const git = this.getGit(userId);
    await withGitWorkspaceGate(this.userDir(userId), () =>
      this.withCommitLock(userId, async () => {
        await git.checkoutBranch(branchName, fromCommitHash);
      }),
    );
  }

  async checkoutBranch(userId: string, branchName: string): Promise<void> {
    const git = this.getGit(userId);
    await withGitWorkspaceGate(this.userDir(userId), () =>
      this.withCommitLock(userId, async () => {
        // simple-git checkout requires a local branch name that already exists
        await git.checkout(branchName);
      }),
    );
  }

  async deleteBranch(userId: string, branchName: string): Promise<void> {
    if (!branchName.startsWith("test_")) {
      throw new Error(`Only test_ prefixed branches can be deleted, got: ${branchName}`);
    }
    const git = this.getGit(userId);
    await withGitWorkspaceGate(this.userDir(userId), () =>
      this.withCommitLock(userId, async () => {
        await git.deleteLocalBranch(branchName);
      }),
    );
  }

  async listBranches(userId: string): Promise<string[]> {
    const git = this.getGit(userId);
    const branches = await git.branchLocal();
    return branches.all;
  }

  async getCurrentBranch(userId: string): Promise<string> {
    const git = this.getGit(userId);
    const branches = await git.branchLocal();
    return branches.current;
  }

  /** Get the main branch name (handles both 'main' and 'master') */
  async getMainBranch(userId: string): Promise<string> {
    const branches = await this.listBranches(userId);
    if (branches.includes("main")) return "main";
    if (branches.includes("master")) return "master";
    return branches[0] ?? "main";
  }

  /** Read a file at a specific commit without checking out (uses git show) */
  async readFileAtCommit(userId: string, commitHash: string, filePath: string): Promise<string | null> {
    const git = this.getGit(userId);
    try {
      return await git.show([`${commitHash}:${filePath}`]);
    } catch {
      return null;
    }
  }

  /** Read original bytes from a reachable commit without text decoding. */
  async readBufferAtCommit(
    userId: string,
    commitHash: string,
    repositoryPath: string,
    maxBytes = 20 * 1024 * 1024,
  ): Promise<Buffer | null> {
    if (!isValidCommitHash(commitHash) || !isSafeRepositoryPath(repositoryPath) || maxBytes < 1) return null;
    const git = this.getGit(userId);
    try {
      await git.raw(["merge-base", "--is-ancestor", commitHash, "HEAD"]);
      if (this.fitsShowArgument(userId, commitHash, repositoryPath)) {
        // One `git show` spawn instead of ls-tree + cat-file. Long arguments
        // (e.g. note assets: nodes/<long-node-id>/assets/<64-hex>.png) take
        // the blob-object path below because passing `${commitHash}:${path}`
        // to `git show` breaks on Windows once cwd + argument exceeds
        // MAX_PATH with "Filename too long".
        return await runGitBufferCommand(this.userDir(userId), ["show", `${commitHash}:${repositoryPath}`], maxBytes);
      }
      // Resolve the blob object first, then read it by its short object id.
      const blobHash = await this.resolveBlobHashAtCommit(userId, commitHash, repositoryPath);
      if (!blobHash) return null;
      return await runGitBufferCommand(this.userDir(userId), ["cat-file", "blob", blobHash], maxBytes);
    } catch {
      return null;
    }
  }

  /** Whether `${commitHash}:${repositoryPath}` stays below the Windows MAX_PATH budget. */
  private fitsShowArgument(userId: string, commitHash: string, repositoryPath: string): boolean {
    if (process.platform !== "win32") return true;
    return this.userDir(userId).length + 1 + commitHash.length + 1 + repositoryPath.length <= 240;
  }

  /** Look up the blob object stored at `<commitHash>:<repositoryPath>`. */
  private async resolveBlobHashAtCommit(
    userId: string,
    commitHash: string,
    repositoryPath: string,
  ): Promise<string | null> {
    try {
      const output = await runGitCommand(
        this.userDir(userId),
        ["--literal-pathspecs", "ls-tree", "-z", commitHash, "--", repositoryPath],
      );
      for (const record of output.split("\0")) {
        if (!record) continue;
        const match = /^[0-7]{6} blob ([0-9a-f]{40,64})\t(.+)$/.exec(record);
        if (match?.[2] === repositoryPath) return match[1] ?? null;
      }
      return null;
    } catch {
      return null;
    }
  }

  async getCommitParents(userId: string, commitHash: string): Promise<string[]> {
    if (!isValidCommitHash(commitHash)) return [];
    try {
      const output = await this.getGit(userId).raw(["rev-list", "--parents", "-n", "1", commitHash]);
      return output.trim().split(/\s+/).slice(1).filter((hash) => COMMIT_HASH_RE.test(hash));
    } catch {
      return [];
    }
  }

  /** List all files tracked at a specific commit (uses git ls-tree) */
  async listFilesAtCommit(userId: string, commitHash: string): Promise<string[]> {
    const git = this.getGit(userId);
    try {
      const output = await git.raw(["ls-tree", "-r", "--name-only", commitHash]);
      return output.trim().split("\n").filter(Boolean);
    } catch {
      return [];
    }
  }

  /** Clean uncommitted changes from the working tree, scoped to nodes/.
   *  Used when reverting to the current HEAD (target === HEAD): even though
   *  no commit needs to be created, half-finished artifacts left by a
   *  cancel/crash before autoCommit (untracked node dirs, modified map.json)
   *  must be cleaned so the tree returns to a consistent state.
   *
   *  - Untracked node directories under nodes/ (not_added) are removed.
   *    Only nodes/<id>/... is touched — config.json, traces/, _trash/,
   *    replay-log.jsonl are gitignored and never appear in not_added, so
   *    they are safe. We additionally skip nodes/_* (internal dirs).
   *  - Modified tracked files are restored to HEAD via `git checkout -- .`.
   *
   *  Does NOT create a commit. Caller must hold the commit lock. */
  private async cleanUncommittedWorkingTree(userId: string): Promise<void> {
    const git = this.getGit(userId);
    const userDir = this.userDir(userId);
    try {
      const status = await git.status();
      // Collect untracked node dirs (nodes/<id>/...) from not_added.
      const untrackedNodeDirs = new Set<string>();
      for (const f of status.not_added) {
        if (f.startsWith("nodes/") && !f.startsWith("nodes/_")) {
          const parts = f.split("/");
          if (parts.length >= 2 && parts[1]) untrackedNodeDirs.add(parts[1]);
        }
      }
      for (const nodeId of untrackedNodeDirs) {
        await fse.remove(path.join(userDir, "nodes", nodeId)).catch((err: unknown) => {
          logWarn("git-state-service: cleanUncommittedWorkingTree failed to remove untracked node dir", {
            userId, nodeId, err: err instanceof Error ? err.message : String(err),
          });
        });
      }
      // Restore modified tracked files to HEAD content.
      await git.checkout(["--", "."]).catch((err: unknown) => {
        logWarn("git-state-service: cleanUncommittedWorkingTree git checkout failed", {
          userId, err: err instanceof Error ? err.message : String(err),
        });
      });
    } catch (err: unknown) {
      logWarn("git-state-service: cleanUncommittedWorkingTree status failed", {
        userId, err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Restore the working directory to a snapshot of the target commit,
   *  then create a new commit on top of HEAD. This is a "snapshot revert" —
   *  history remains linear, no branches or conflicts.
   *  - config.json is excluded from restoration
   *  - _version fields are kept at CURRENT_DATA_VERSION to prevent eager re-migration
   */
  async restoreSnapshot(userId: string, targetCommitHash: string): Promise<GitCommitInfo> {
    return withGitWorkspaceGate(this.userDir(userId), () =>
      this.restoreSnapshotUnlocked(userId, targetCommitHash),
    );
  }

  private async restoreSnapshotUnlocked(userId: string, targetCommitHash: string): Promise<GitCommitInfo> {
    return this.withCommitLock(userId, async () => {
      await this.ensureRepoUnlocked(userId);

      const userDir = this.userDir(userId);
      const git = this.getGit(userId);

      // Get target commit file list
      const targetFiles = await this.listFilesAtCommit(userId, targetCommitHash);
      const preservedPaths = new Set(["config.json", ".gitignore", ".gitkeep"]);
      const targetFileSet = new Set(
        targetFiles.filter(
          (f) =>
            !preservedPaths.has(f) &&
            f !== "nodes/_orphan.json" &&
            f !== "nodes/_trash.json" &&
            f !== "nodes/_inbox.json",
        ),
      );

      // Get current HEAD file list
      const currentFiles = await this.listFilesAtCommit(userId, "HEAD");
      const currentFileSet = new Set(currentFiles);

      // Delete files that exist now but not in target; never delete preserved
      // repository metadata/config/internal files.
      const filesToDelete = [...currentFileSet].filter(
        (f) => !preservedPaths.has(f) && !targetFileSet.has(f),
      );

      // Publish the full file-set replacement (deletes + writes) as one journal
      // transaction so a crash/error cannot leave a half-reverted working tree.
      // mapDirs is empty: the caller already holds the map write lock + Git gate.
      await runFileTransaction({
        dataDir: this.dataDir,
        mapDirs: [],
        bumpRevision: false,
        label: `git-restore:${userId}`,
        hooks: this.transactionHooks,
        prepare: async (builder) => {
          for (const filePath of filesToDelete) {
            await builder.delete(path.join(userDir, filePath));
          }
          for (const filePath of targetFileSet) {
            const fullPath = path.join(userDir, filePath);
            if (isImageRepositoryPath(filePath)) {
              const bytes = await this.readBufferAtCommit(userId, targetCommitHash, filePath);
              if (bytes === null) {
                logWarn("git-state-service: restoreSnapshot — failed to read image from target commit", { userId, filePath });
                continue;
              }
              await builder.write(fullPath, bytes);
              continue;
            }
            const content = await this.readFileAtCommit(userId, targetCommitHash, filePath);
            if (content === null) continue;

            // Preserve _version = CURRENT_DATA_VERSION for map.json, node.json, and mastery.json
            let finalContent = content;
            if (
              filePath === "map.json" ||
              filePath.match(/^nodes\/[^/]+\/node\.json$/) ||
              filePath.match(/^nodes\/[^/]+\/mastery\.json$/)
            ) {
              try {
                const json = JSON.parse(content);
                if (typeof json._version !== "number" || json._version !== CURRENT_DATA_VERSION) {
                  json._version = CURRENT_DATA_VERSION;
                  if (filePath === "map.json" && "_migration_failed" in json) {
                    delete json._migration_failed;
                  }
                  if (filePath.match(/^nodes\/[^/]+\/mastery\.json$/)) {
                    if (json.quiz_count === undefined) json.quiz_count = 0;
                    if (json.concepts === undefined) json.concepts = [];
                  }
                  finalContent = JSON.stringify(json, null, 2);
                }
              } catch (err) {
                logWarn("git-state-service: restoreSnapshot — file not valid JSON, writing as-is", {
                  userId,
                  filePath,
                  err: err instanceof Error ? err.message : String(err),
                });
              }
            }
            await builder.write(fullPath, finalContent);
          }
        },
      });

      // Clean up empty directories left after deletions (non-critical cosmetic).
      const nodesDir = path.join(userDir, "nodes");
      if (await fse.pathExists(nodesDir)) {
        await cleanEmptyDirs(nodesDir);
      }

      // Stage all changes and create the revert commit
      const headCommit = await this.getHeadCommit(userId);
      if (headCommit.fullHash === targetCommitHash) {
        // Target is already HEAD: no new commit needed, but the working tree
        // may still hold uncommitted half-finished artifacts (e.g. untracked
        // node dirs left by a cancel before autoCommit). Clean them so the
        // tree returns to a consistent state. No commit is created — HEAD
        // reference is unchanged.
        await this.cleanUncommittedWorkingTree(userId);
        return headCommit;
      }

      await git.add("-A");
      const status = await git.status();
      const hasChanges = status.not_added.length > 0
        || status.created.length > 0
        || status.modified.length > 0
        || status.deleted.length > 0
        || status.staged.length > 0;

      if (hasChanges) {
        await git.commit(`revert: 回退到 ${headCommit.timestamp} 版本`);
      }

      return this.getHeadCommit(userId);
    });
  }

  /** Revert to a specific commit using snapshot strategy.
   *  Returns structured result with count of reverted commits and any warnings.
   *
   *  If `mapService` is provided, the entire revert is wrapped in that user's
   *  `withWriteLock` so it is mutually exclusive with session turns and direct
   *  REST edits (scheme B). This closes the historical crack where `git reset`
   *  / file-level writes bypassed MapService and could race concurrent
   *  `writeNode` calls. Lock order is withWriteLock (outer) → withCommitLock
   *  (inner, used by restoreSnapshot); revertToCommit is the only path that
   *  holds both, so no deadlock is possible. After reverting, the in-memory
   *  content revision is bumped so polling clients refresh to the reverted
   *  tree. The revert itself runs to completion regardless of duration (the
   *  write lock has no execution timeout). */
  async revertToCommit(
    userId: string,
    targetCommitHash: string,
    mapService?: MapWriteLock,
    options: RevertOptions = {},
  ): Promise<RevertResult> {
    if (!isValidCommitHash(targetCommitHash)) {
      throw new Error(`invalid commit hash: ${targetCommitHash}`);
    }
    await this.ensureRepo(userId);

    const runRevert = async (): Promise<RevertResult> => {
      const headCommit = await this.getHeadCommit(userId);
      if (headCommit.fullHash === targetCommitHash) {
        // Target is HEAD: no history to revert, but the working tree may hold
        // uncommitted half-finished artifacts (cancel/crash before autoCommit).
        // Clean them under the commit lock so the tree is consistent.
        await this.withCommitLock(userId, async () => {
          await this.cleanUncommittedWorkingTree(userId);
        });
        await options.afterRevert?.();
        return {
          newCommit: headCommit,
          revertedCommitCount: 0,
          warnings: ["目标版本已是当前版本，无需回退"],
        };
      }

      // I05.2：影响检查必须在写锁内执行，避免检查后、回退前被并发写入改变现状。
      await options.beforeRevert?.();

      // Count commits between HEAD and target
      const git = this.getGit(userId);
      let revertedCommitCount = 0;
      try {
        const log = await git.log({ from: targetCommitHash, to: "HEAD" });
        revertedCommitCount = log.all.length;
      } catch (err) {
        // If log fails (e.g., target is the initial commit), estimate from full log
        logWarn("git-state-service: revertToCommit — git.log failed, falling back to full log", { userId, targetCommitHash, err: err instanceof Error ? err.message : String(err) });
        const fullLog = await this.getLog(userId, 1000);
        const targetIdx = fullLog.findIndex(c => c.fullHash === targetCommitHash);
        revertedCommitCount = targetIdx >= 0 ? targetIdx : 0;
      }

      const newCommit = await this.restoreSnapshotUnlocked(userId, targetCommitHash);
      await options.afterRevert?.();

      const warnings: string[] = [];
      // Check for potential html_files inconsistency
      const isDirty = await this.isDirty(userId);
      if (isDirty) {
        warnings.push("回退后仍有未提交的更改");
      }

      return {
        newCommit,
        revertedCommitCount,
        warnings,
      };
    };

    // Wrap in the per-user write lock so the revert is mutually exclusive with
    // session turns and direct edits. Inside this lock we may still acquire
    // withCommitLock (via restoreSnapshot) — lock order is write→commit.
    if (mapService) {
      return await mapService.withWriteLock(userId, async () => {
        const result = await withGitWorkspaceGate(this.userDir(userId), () => runRevert());
        // The on-disk tree changed under us; bump identity generation so active
        // old-generation turns reject writes, and bump revision so polling
        // clients refresh to the reverted state.
        mapService.bumpMapIncarnation?.(userId);
        mapService.bumpRevision(userId);
        return result;
      });
    }

    return withGitWorkspaceGate(this.userDir(userId), () => runRevert());
  }
}

function isPrivateRepositoryPath(repositoryPath: string): boolean {
  return repositoryPath === "config.json"
    || repositoryPath === ".kw-notes"
    || repositoryPath.startsWith(".kw-notes/")
    || repositoryPath === "attachments"
    || repositoryPath.startsWith("attachments/");
}

function isImageRepositoryPath(repositoryPath: string): boolean {
  return /^nodes\/[^/]+\/assets\/.+/i.test(repositoryPath)
    || /^nodes\/[^/]+\/.+\.(?:png|jpe?g|webp|gif)$/i.test(repositoryPath);
}

function parseGitLogRecords(output: string): GitPathCommitInfo[] {
  const commits: GitPathCommitInfo[] = [];
  for (const rawRecord of output.split("\u001e")) {
    const record = rawRecord.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
    if (!record) continue;
    const fields = record.split("\0");
    const fullHash = fields[0] ?? "";
    const parents = (fields[1] ?? "").split(/\s+/).filter((hash) => COMMIT_HASH_RE.test(hash));
    const timestamp = fields[2] ?? "";
    const subject = fields[3] ?? "";
    if (!COMMIT_HASH_RE.test(fullHash) || !timestamp) continue;
    const body = fields.slice(4).join("\0").trim();
    commits.push({
      hash: fullHash.slice(0, 7),
      fullHash,
      message: [subject, body].filter(Boolean).join("\n"),
      timestamp,
      parents,
    });
  }
  return commits;
}

function isSafeRepositoryPath(repositoryPath: string): boolean {
  if (!repositoryPath || repositoryPath.includes("\\") || repositoryPath.includes("\0") || repositoryPath.startsWith("/")) return false;
  const segments = repositoryPath.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..")
    && segments[0] !== ".git";
}
/** Recursively remove empty directories */
async function cleanEmptyDirs(dir: string): Promise<void> {
  try {
    const entries = await fse.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith("_")) {
        const fullPath = path.join(dir, entry.name);
        await cleanEmptyDirs(fullPath);
        // Remove if empty after cleaning children
        const remaining = await fse.readdir(fullPath);
        if (remaining.length === 0) {
          await fse.remove(fullPath);
        }
      }
    }
  } catch (err) {
    // Directory may have been removed already
    logWarn("git-state-service: cleanEmptyDirs — readdir/remove failed (dir may be gone)", { dir, err: err instanceof Error ? err.message : String(err) });
  }
}

export interface RevertOptions {
  /** 在写锁内、真正回退前执行；抛错即中止回退（I05.2 影响检查）。 */
  readonly beforeRevert?: () => Promise<void>;
  /** 在写锁内、回退完成后执行；用于让笔记预览、旧保存与定时记录失效。 */
  readonly afterRevert?: () => Promise<void>;
}

export interface RevertResult {
  newCommit: GitCommitInfo;
  revertedCommitCount: number;
  warnings: string[];
}
