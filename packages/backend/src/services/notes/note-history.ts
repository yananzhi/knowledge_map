import { createHash, randomUUID } from "node:crypto";
import { TextDecoder } from "node:util";
import {
  NoteHistorySourceSchema,
  type NoteAsset,
  type NoteHistoryDetail,
  type NoteHistoryEntry,
  type NoteHistoryPage,
  type NoteHistorySource,
  type NoteScope,
  type NoteTarget,
  type KnowledgeNode,
} from "@knowledge-world/shared";
import { isLinkNode } from "@knowledge-world/shared";
import { isValidNodeId } from "../../agents/path-guard.js";
import type { GitCommitInfo, GitPathCommitInfo, GitRepositoryWriteSession, GitStateService } from "../git-state-service.js";
import { MapService } from "../map-service.js";
import { NoteAssets } from "./note-assets.js";
import type { NoteImageBytes } from "./note-assets.js";
import { NoteStore } from "./note-store.js";
import { hashNoteMarkdown, NoteHistoryScheduler, type NoteHistoryPendingEntry } from "./note-history-scheduler.js";
import { formatNoteCommitMessage, noteRepositoryPaths, parseNoteCommitMessage } from "./note-git.js";

const HISTORY_PAGE_SIZE = 20;
const NOTE_HISTORY_READ_LIMIT = 100_000;
const EMPTY_MARKDOWN_HASH = hashNoteMarkdown("");
const CANDIDATE_COMMITS_CACHE = new Map<string, { readonly head: string | null; readonly commits: readonly GitPathCommitInfo[] }>();
const CANDIDATE_COMMITS_CACHE_LIMIT = 500;
/** Commit contents are immutable, so a snapshot read at (commit, noteUid) can be reused across reads. */
const COMMITTED_SNAPSHOT_CACHE = new Map<string, CommittedNoteSnapshot>();
const COMMITTED_SNAPSHOT_CACHE_LIMIT = 200;

/**
 * git `%aI` keeps the committer's numeric offset (`+08:00`), while the shared
 * API schema (and clients) require a strict UTC ISO datetime.
 */
function toSharedDateTime(timestamp: string): string {
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? timestamp : new Date(parsed).toISOString();
}

export class NoteHistoryServiceError extends Error {
  constructor(readonly code: "HISTORY_UNAVAILABLE" | "NOTE_CONFLICT" | "NOTE_NOT_FOUND" | "NOTE_READ_ONLY", message: string) {
    super(message);
    this.name = "NoteHistoryServiceError";
  }
}

export interface NoteHistoryServiceOptions {
  readonly mapDir: string;
  readonly dirKey: string;
  readonly scope: NoteScope;
  readonly mapService: MapService;
  readonly gitService: GitStateService;
  readonly store: NoteStore;
  readonly assets: NoteAssets;
}

interface CommittedNoteSnapshot {
  readonly nodeId: string;
  readonly label: string;
  readonly markdown: string;
  readonly assets: readonly NoteAsset[];
  readonly contentHash: string;
}

interface CommittedHistoryItem {
  readonly commit: GitPathCommitInfo;
  readonly snapshot: CommittedNoteSnapshot;
}

export interface NoteManualVersionResult {
  readonly entry: NoteHistoryEntry;
  readonly existing: boolean;
}

export class NoteHistoryService {
  private readonly scheduler: NoteHistoryScheduler;

  constructor(private readonly options: NoteHistoryServiceOptions) {
    this.scheduler = NoteHistoryScheduler.forMap({
      mapDir: options.mapDir,
      onDue: (pending, lastTimedCommitAt) => this.commitDue(pending, lastTimedCommitAt),
    });
  }

  async recordSaved(target: NoteTarget, markdown: string, assets: readonly NoteAsset[]): Promise<void> {
    await this.scheduler.recordChange({
      nodeId: target.nodeId,
      noteUid: target.noteUid,
      markdown,
      assetHashes: assets.map((asset) => `${asset.path}:${asset.sha256}`).sort(),
    });
  }

  /**
   * Align the scheduled auto-commit with the manuscript on disk: drop a stale
   * pending entry once the content matches the latest commit, or schedule one
   * when the manuscript is newer than history (e.g. notes written before
   * history existed). Only history entry points call this; plain note reads
   * stay git-free.
   */
  async reconcileSchedule(
    target: NoteTarget,
    markdown: string,
    assets: readonly NoteAsset[],
  ): Promise<void> {
    const available = await this.options.gitService.isGitAvailable().catch(() => false);
    if (!available) return;
    const schedulerState = await this.scheduler.getState();
    const pending = schedulerState.pending.some((entry) => entry.noteUid === target.noteUid);
    const latest = await this.findLatest(target);
    const currentHash = hashNoteMarkdown(markdown, assets.map((asset) => `${asset.path}:${asset.sha256}`).sort());
    const latestHash = latest?.snapshot.contentHash ?? EMPTY_MARKDOWN_HASH;
    if (currentHash === latestHash) {
      if (pending) await this.scheduler.removeNote(target.noteUid);
    } else if (!pending) {
      await this.recordSaved(target, markdown, assets);
    }
  }

  /** Committed content no longer needs a scheduled auto-commit entry. */
  private async clearScheduledCommit(target: NoteTarget): Promise<void> {
    await this.scheduler.removeNote(target.noteUid);
  }

  async getLatestCommitHash(target: NoteTarget): Promise<string | null> {
    const latest = await this.findLatest(target);
    return latest?.commit.fullHash ?? null;
  }

  async readDetail(target: NoteTarget, commitInput: string): Promise<NoteHistoryDetail> {
    if (!(await this.options.gitService.isGitAvailable())) {
      throw new NoteHistoryServiceError("HISTORY_UNAVAILABLE", "Git 版本历史暂不可用");
    }
    const commit = await this.resolveCandidate(target, commitInput);
    const snapshot = await this.readSnapshotAtCommit(commit.fullHash, target.noteUid, target.nodeId, commit);
    if (!snapshot) {
      throw new NoteHistoryServiceError("NOTE_NOT_FOUND", "该版本不包含这篇笔记");
    }
    const metadata = parseNoteCommitMessage(commit.message);
    return {
      nodeId: snapshot.snapshot.nodeId,
      noteUid: target.noteUid,
      commit: commit.fullHash,
      parentCommit: commit.parents[0] ?? null,
      source: metadata.source,
      time: toSharedDateTime(commit.timestamp),
      summary: metadata.summary || "笔记内容版本",
      requestId: metadata.requestId,
      markdown: snapshot.snapshot.markdown,
      assets: [...snapshot.snapshot.assets],
      canRestore: !snapshot.snapshot.assets.some((asset) => asset.missing),
    };
  }

  async readHistoricalAsset(
    target: NoteTarget,
    commitInput: string,
    fileName: string,
  ): Promise<NoteImageBytes> {
    if (!/^[a-f0-9]{64}\.(?:png|jpe?g|webp|gif)$/.test(fileName)) {
      throw new NoteHistoryServiceError("NOTE_NOT_FOUND", "历史图片名称无效");
    }
    const commit = await this.resolveCandidate(target, commitInput);
    const snapshot = await this.readSnapshotAtCommit(commit.fullHash, target.noteUid, target.nodeId, commit);
    if (!snapshot) throw new NoteHistoryServiceError("NOTE_NOT_FOUND", "该版本不包含这篇笔记");
    const assetPath = `./assets/${fileName}`;
    const asset = snapshot.snapshot.assets.find((candidate) => candidate.path === assetPath);
    if (!asset) throw new NoteHistoryServiceError("NOTE_NOT_FOUND", "图片不属于这份历史稿");
    if (asset.missing) throw new NoteHistoryServiceError("NOTE_NOT_FOUND", "历史稿引用的图片缺失");
    const bytes = await this.options.gitService.readBufferAtCommit(
      this.options.dirKey,
      commit.fullHash,
      `nodes/${snapshot.snapshot.nodeId}/assets/${fileName}`,
    );
    if (!bytes) throw new NoteHistoryServiceError("NOTE_NOT_FOUND", "历史图片无法读取");
    return { bytes, mediaType: asset.mediaType };
  }

  /** Load and verify every referenced image of a historical version before restoring it. */
  async readHistoricalSnapshotAssets(
    target: NoteTarget,
    commitInput: string,
  ): Promise<Array<{ readonly asset: NoteAsset; readonly bytes: Buffer }>> {
    const detail = await this.readDetail(target, commitInput);
    if (detail.assets.some((asset) => asset.missing)) {
      throw new NoteHistoryServiceError("NOTE_NOT_FOUND", "历史稿引用的图片缺失，恢复前请先处理缺失图片");
    }
    const entries: Array<{ readonly asset: NoteAsset; readonly bytes: Buffer }> = [];
    for (const asset of detail.assets) {
      const relative = asset.path.startsWith("./") ? asset.path.slice(2) : asset.path;
      const bytes = await this.options.gitService.readBufferAtCommit(
        this.options.dirKey,
        detail.commit,
        `nodes/${detail.nodeId}/${relative}`,
      );
      if (!bytes) {
        throw new NoteHistoryServiceError("NOTE_NOT_FOUND", "历史稿引用的图片无法读取，恢复已停止");
      }
      if (bytes.byteLength !== asset.byteLength || sha256Hex(bytes) !== asset.sha256) {
        throw new NoteHistoryServiceError("HISTORY_UNAVAILABLE", "历史稿图片摘要校验失败，恢复已停止");
      }
      entries.push({ asset, bytes });
    }
    return entries;
  }

  /** Commit the current manuscript before a restore so the replaced state stays recoverable. */
  async protectCurrent(
    target: NoteTarget,
    markdown: string,
    assets: readonly NoteAsset[],
    summary: string,
    session: GitRepositoryWriteSession,
  ): Promise<{ readonly commit: GitCommitInfo; readonly protected: boolean }> {
    const latest = await this.findLatest(target);
    const contentHash = hashNoteMarkdown(markdown, assets.map((asset) => `${asset.path}:${asset.sha256}`).sort());
    if (latest?.snapshot.contentHash === contentHash) {
      return { commit: latest.commit, protected: false };
    }
    const commit = await session.commitPaths(
      formatNoteCommitMessage({
        source: "protect",
        noteUid: target.noteUid,
        requestId: randomUUID(),
        previousCommit: latest?.commit.fullHash ?? null,
        summary,
      }),
      noteRepositoryPaths(target.nodeId, assets),
    );
    const saved = await this.readSnapshotAtCommit(commit.fullHash, target.noteUid, target.nodeId);
    if (!saved || saved.snapshot.contentHash !== contentHash) {
      throw new NoteHistoryServiceError("HISTORY_UNAVAILABLE", "Git 未能确认恢复前保护稿，已停止恢复");
    }
    return { commit, protected: true };
  }

  /** Record a restore as one new history version and verify the committed bytes. */
  async commitRestore(
    target: NoteTarget,
    requestId: string,
    markdown: string,
    assets: readonly NoteAsset[],
    previousCommit: string | null,
    message: string,
    session: GitRepositoryWriteSession,
    source: "restore" | "ai" = "restore",
  ): Promise<GitCommitInfo> {
    const commit = await session.commitPaths(
      formatNoteCommitMessage({
        source,
        noteUid: target.noteUid,
        requestId,
        previousCommit,
        summary: message.trim() || (source === "ai" ? "AI 修改" : "恢复到历史版本"),
      }),
      noteRepositoryPaths(target.nodeId, assets),
    );
    const saved = await this.readSnapshotAtCommit(commit.fullHash, target.noteUid, target.nodeId);
    const contentHash = hashNoteMarkdown(markdown, assets.map((asset) => `${asset.path}:${asset.sha256}`).sort());
    if (!saved || saved.snapshot.contentHash !== contentHash) {
      throw new NoteHistoryServiceError("HISTORY_UNAVAILABLE", "Git 未能确认恢复后的笔记版本");
    }
    await this.clearScheduledCommit(target);
    return commit;
  }

  /** Record a newly created note as its first AI history version. */
  async commitNewNote(
    target: NoteTarget,
    requestId: string,
    markdown: string,
    assets: readonly NoteAsset[],
    message: string,
    session: GitRepositoryWriteSession,
    extraPaths: readonly string[] = [],
  ): Promise<GitCommitInfo> {
    const paths = [...new Set([
      ...noteRepositoryPaths(target.nodeId, assets),
      ...extraPaths,
    ])].sort();
    const commit = await session.commitPaths(
      formatNoteCommitMessage({
        source: "ai",
        noteUid: target.noteUid,
        requestId,
        previousCommit: null,
        summary: message.trim() || "AI 新建",
      }),
      paths,
    );
    const saved = await this.readSnapshotAtCommit(commit.fullHash, target.noteUid, target.nodeId);
    const contentHash = hashNoteMarkdown(markdown, assets.map((asset) => `${asset.path}:${asset.sha256}`).sort());
    if (!saved || saved.snapshot.contentHash !== contentHash) {
      throw new NoteHistoryServiceError("HISTORY_UNAVAILABLE", "Git 未能确认新建笔记版本");
    }
    return commit;
  }

  /** Find the commit produced by a specific note operation (used for retry/recovery). */
  async findCommitByOperation(
    target: NoteTarget,
    requestId: string,
    expectedContentHash?: string,
  ): Promise<GitPathCommitInfo | null> {
    const commits = await this.options.gitService.getLogForGrep(
      this.options.dirKey,
      `Note-Operation: ${requestId}`,
      100,
    );
    for (const commit of commits) {
      const metadata = parseNoteCommitMessage(commit.message);
      if (metadata.requestId !== requestId || metadata.noteUid !== target.noteUid) continue;
      const snapshot = await this.readSnapshotAtCommit(commit.fullHash, target.noteUid, target.nodeId, commit);
      if (snapshot && (expectedContentHash === undefined || snapshot.snapshot.contentHash === expectedContentHash)) {
        return commit;
      }
    }
    return null;
  }

  async listHistory(target: NoteTarget, cursor: string | null = null): Promise<NoteHistoryPage> {
    if (!(await this.options.gitService.isGitAvailable())) {
      throw new NoteHistoryServiceError("HISTORY_UNAVAILABLE", "Git 版本历史暂不可用");
    }
    const history = await this.readContentHistory(target);
    const cursorIndex = cursor === null ? -1 : history.findIndex((entry) => entry.commit === cursor);
    if (cursor !== null && cursorIndex < 0) {
      throw new NoteHistoryServiceError("NOTE_CONFLICT", "历史分页位置已失效，请重新加载");
    }
    const start = cursorIndex + 1;
    const entries = history.slice(start, start + HISTORY_PAGE_SIZE);
    const nextCursor = start + entries.length < history.length ? entries.at(-1)?.commit ?? null : null;
    return { entries, nextCursor };
  }

  async saveManualVersion(
    target: NoteTarget,
    requestId: string,
    summary: string,
    markdown: string,
    assets: readonly NoteAsset[],
  ): Promise<NoteManualVersionResult> {
    this.assertWritableTarget(await this.readCurrentNode(target), target);
    if (!(await this.options.gitService.isGitAvailable())) {
      throw new NoteHistoryServiceError("HISTORY_UNAVAILABLE", "Git 版本历史暂不可用，正文仍可继续保存");
    }

    const existing = await this.findOperation(target, requestId);
    if (existing) return { entry: existing, existing: true };

    const contentHash = hashNoteMarkdown(markdown, assets.map((asset) => `${asset.path}:${asset.sha256}`).sort());
    const latest = await this.findLatest(target);
    if (latest?.snapshot.contentHash === contentHash) {
      await this.clearScheduledCommit(target);
      return { entry: this.toEntry(latest.commit, latest.snapshot, !latest.snapshot.assets.some((asset) => asset.missing)), existing: true };
    }

    const previousCommit = latest?.commit.fullHash ?? null;
    const commit = await this.options.gitService.commitPathsIfAvailable(
      this.options.dirKey,
      formatNoteCommitMessage({
        source: "manual",
        noteUid: target.noteUid,
        requestId,
        previousCommit,
        summary: summary.trim() || "手动保存版本",
      }),
      noteRepositoryPaths(target.nodeId, assets),
    );
    if (!commit) throw new NoteHistoryServiceError("HISTORY_UNAVAILABLE", "Git 版本历史暂不可用");

    const saved = await this.readSnapshotAtCommit(commit.fullHash, target.noteUid, target.nodeId);
    if (!saved || saved.snapshot.contentHash !== contentHash) {
      throw new NoteHistoryServiceError("HISTORY_UNAVAILABLE", "Git 未能确认手动版本，请保留当前笔记并重试");
    }
    const latestAfterCommit = await this.findLatest(target);
    if (!latestAfterCommit || latestAfterCommit.snapshot.contentHash !== contentHash) {
      throw new NoteHistoryServiceError("HISTORY_UNAVAILABLE", "Git 未能确认手动版本，请保留当前笔记并重试");
    }
    const entry = this.toEntry(latestAfterCommit.commit, latestAfterCommit.snapshot, !latestAfterCommit.snapshot.assets.some((asset) => asset.missing));
    await this.clearScheduledCommit(target);
    return { entry, existing: latestAfterCommit.commit.fullHash !== commit.fullHash };
  }

  private async commitDue(
    pending: readonly NoteHistoryPendingEntry[],
    _lastTimedCommitAt: string | null,
  ): Promise<{ completed: readonly Pick<NoteHistoryPendingEntry, "noteUid" | "markdownSha256">[]; commitAt: string | null }> {
    return this.options.mapService.withWriteLock(this.options.dirKey, async () => {
      const transactions = await this.options.store.listTransactions();
      const completed: Array<Pick<NoteHistoryPendingEntry, "noteUid" | "markdownSha256">> = [];
      const eligible: Array<{ readonly entry: NoteHistoryPendingEntry; readonly assets: readonly NoteAsset[] }> = [];

      for (const entry of pending) {
        if (transactions.some((transaction) => transaction.target.noteUid === entry.noteUid)) continue;
        if (!isValidNodeId(entry.nodeId)) {
          completed.push({ noteUid: entry.noteUid, markdownSha256: entry.markdownSha256 });
          continue;
        }
        const node = await this.options.mapService.readNode(this.options.dirKey, entry.nodeId).catch(() => null);
        if (!node || node.node_type !== "page:note" || node.note_uid !== entry.noteUid) {
          completed.push({ noteUid: entry.noteUid, markdownSha256: entry.markdownSha256 });
          continue;
        }
        const target: NoteTarget = { ...this.options.scope, nodeId: entry.nodeId, noteUid: entry.noteUid };
        const body = await this.options.store.readBody(target).catch(() => null);
        if (!body) continue;
        const assets = await this.options.assets.readAssets(target, body.markdown);
        if (assets.some((asset) => asset.missing)) continue;
        const currentHash = hashNoteMarkdown(body.markdown, assets.map((asset) => `${asset.path}:${asset.sha256}`).sort());
        if (currentHash !== entry.markdownSha256) {
          await this.recordSaved(target, body.markdown, assets);
          continue;
        }
        eligible.push({ entry, assets });
      }

      if (eligible.length === 0) return { completed, commitAt: null };
      const firstEligible = eligible[0];
      if (!firstEligible) return { completed, commitAt: null };
      if (!(await this.options.gitService.isGitAvailable())) return { completed, commitAt: null };

      const paths = [...new Set(eligible.flatMap(({ entry, assets }) => noteRepositoryPaths(entry.nodeId, assets)))].sort();
      const headBefore = await this.options.gitService.getHeadCommit(this.options.dirKey).catch(() => null);
      const commit = await this.options.gitService.withRepositoryWriteLock(this.options.dirKey, async (session) => {
        await session.ensureRepo();
        return session.commitPaths(
          formatNoteCommitMessage({
            source: "scheduled",
            noteUid: firstEligible.entry.noteUid,
            requestId: randomUUID(),
            previousCommit: headBefore?.fullHash ?? null,
            changeCount: eligible.length,
            summary: eligible.length === 1 ? "自动保存笔记" : `合并保存 ${eligible.length} 篇笔记`,
          }),
          paths,
        );
      });

      for (const { entry } of eligible) {
        const saved = await this.readSnapshotAtCommit(commit.fullHash, entry.noteUid, entry.nodeId);
        if (saved && saved.snapshot.contentHash === entry.markdownSha256) {
          completed.push({ noteUid: entry.noteUid, markdownSha256: entry.markdownSha256 });
        }
      }
      return {
        completed,
        commitAt: headBefore && headBefore.fullHash !== commit.fullHash
          ? toSharedDateTime(commit.timestamp)
          : null,
      };
    });
  }

  private async findOperation(target: NoteTarget, requestId: string): Promise<NoteHistoryEntry | null> {
    const commits = await this.candidateCommits(target);
    for (const commit of commits) {
      const metadata = parseNoteCommitMessage(commit.message);
      if (metadata.source !== "manual" || metadata.noteUid !== target.noteUid || metadata.requestId !== requestId) continue;
      const snapshot = await this.readSnapshotAtCommit(commit.fullHash, target.noteUid, target.nodeId, commit);
      if (snapshot) return this.toEntry(commit, snapshot.snapshot, !snapshot.snapshot.assets.some((asset) => asset.missing));
    }
    return null;
  }

  private async findLatest(target: NoteTarget): Promise<CommittedHistoryItem | null> {
    const commits = await this.candidateCommits(target);
    for (const commit of commits) {
      const snapshot = await this.readSnapshotAtCommit(commit.fullHash, target.noteUid, target.nodeId, commit);
      if (snapshot) return { commit, snapshot: snapshot.snapshot };
    }
    return null;
  }

  private async readContentHistory(target: NoteTarget): Promise<NoteHistoryEntry[]> {
    const commits = await this.candidateCommits(target);
    const entries: NoteHistoryEntry[] = [];
    for (const commit of commits) {
      const current = await this.readSnapshotAtCommit(commit.fullHash, target.noteUid, target.nodeId, commit);
      if (!current) continue;
      const parentHash = commit.parents[0] ?? null;
      const parent = parentHash ? await this.readSnapshotAtCommit(parentHash, target.noteUid, target.nodeId) : null;
      if (parent?.snapshot.contentHash === current.snapshot.contentHash) continue;
      if (!parent && current.snapshot.contentHash === EMPTY_MARKDOWN_HASH) continue;
      entries.push(this.toEntry(commit, current.snapshot, !current.snapshot.assets.some((asset) => asset.missing)));
    }
    return entries;
  }

  /**
   * Commits that can contain content of this note: commits touching its current
   * path, plus note-service commits found by the immutable `Note-Uid` trailer
   * (which survives a node ID / path change). Path-follow history is still
   * needed for whole-map/chat snapshots made outside the note service.
   */
  private async candidateCommits(target: NoteTarget): Promise<GitPathCommitInfo[]> {
    const head = await this.options.gitService
      .getHeadCommit(this.options.dirKey)
      .then((commit) => commit.fullHash)
      .catch(() => null);
    const cacheKey = `${this.options.mapDir}\0${target.noteUid}`;
    const cached = CANDIDATE_COMMITS_CACHE.get(cacheKey);
    if (cached && cached.head === head) return [...cached.commits];

    // Discover every node id this immutable note may have had. node.json carries
    // the UID, so commits where the UID string was added/removed reveal renamed
    // node directories; the current id is always included. The independent git
    // queries start together, and the path log for the current id does not wait
    // for rename discovery.
    const nodeIds = new Set<string>([target.nodeId]);
    const [uidCommits, byUid, currentNodeLogs] = await Promise.all([
      this.options.gitService.getLogForString(this.options.dirKey, target.noteUid),
      this.options.gitService.getLogForGrep(
        this.options.dirKey,
        `Note-Uid: ${target.noteUid}`,
        NOTE_HISTORY_READ_LIMIT,
      ),
      this.options.gitService.getLogForPath(
        this.options.dirKey,
        `nodes/${target.nodeId}/note.md`,
        NOTE_HISTORY_READ_LIMIT,
        true,
      ),
    ]);
    const uidFileMatches = await Promise.all(uidCommits.map(async (commit) => {
      const files = await this.options.gitService.grepFilesAtCommit(
        this.options.dirKey,
        commit.fullHash,
        target.noteUid,
        "nodes",
      );
      return files
        .filter((filePath) => /^nodes\/[a-z]+(?:-[a-z]+)*\/node\.json$/.test(filePath))
        .map((filePath) => ({ commitHash: commit.fullHash, filePath }));
    }));
    const uidNodeFiles = uidFileMatches.flat();
    const uidNodeContents = await Promise.all(uidNodeFiles.map(async ({ commitHash, filePath }) => ({
      filePath,
      content: await this.options.gitService.readFileAtCommit(this.options.dirKey, commitHash, filePath),
    })));
    for (const { filePath, content } of uidNodeContents) {
      if (content === null || content.length > 1024 * 1024) continue;
      const node = parseNodeRecord(content);
      if (node?.note_uid === target.noteUid && node.node_type === "page:note") {
        const nodeId = filePath.split("/")[1];
        if (nodeId) nodeIds.add(nodeId);
      }
    }

    const extraNodeIds = [...nodeIds].filter((nodeId) => nodeId !== target.nodeId);
    const extraNodeLogs = await Promise.all(extraNodeIds.map((nodeId) => this.options.gitService.getLogForPath(
      this.options.dirKey,
      `nodes/${nodeId}/note.md`,
      NOTE_HISTORY_READ_LIMIT,
      true,
    )));
    const merged = new Map<string, GitPathCommitInfo>();
    for (const commit of [...currentNodeLogs, ...extraNodeLogs.flat(), ...byUid]) {
      if (!merged.has(commit.fullHash)) merged.set(commit.fullHash, commit);
    }
    const commits = [...merged.values()].sort((left, right) => {
      const leftTime = Date.parse(left.timestamp);
      const rightTime = Date.parse(right.timestamp);
      if (leftTime !== rightTime) return rightTime - leftTime;
      return left.fullHash.localeCompare(right.fullHash);
    });
    if (CANDIDATE_COMMITS_CACHE.size >= CANDIDATE_COMMITS_CACHE_LIMIT) {
      const oldestKey = CANDIDATE_COMMITS_CACHE.keys().next().value;
      if (oldestKey !== undefined) CANDIDATE_COMMITS_CACHE.delete(oldestKey);
    }
    CANDIDATE_COMMITS_CACHE.set(cacheKey, { head, commits });
    return commits;
  }

  private async resolveCandidate(target: NoteTarget, commitInput: string): Promise<GitPathCommitInfo> {
    const candidates = await this.candidateCommits(target);
    const exact = candidates.find((candidate) => candidate.fullHash === commitInput);
    if (exact) return exact;
    const prefixMatches = candidates.filter((candidate) => candidate.fullHash.startsWith(commitInput));
    if (prefixMatches.length === 1) {
      const match = prefixMatches[0];
      if (match) return match;
    }
    throw new NoteHistoryServiceError("NOTE_NOT_FOUND", "该版本不属于这篇笔记的历史");
  }

  private async readSnapshotAtCommit(
    commitHash: string,
    noteUid: string,
    currentNodeId: string,
    commitInfo?: GitPathCommitInfo,
  ): Promise<{ readonly commit: GitPathCommitInfo; readonly snapshot: CommittedNoteSnapshot } | null> {
    const commit = commitInfo ?? {
      hash: commitHash.slice(0, 7),
      fullHash: commitHash,
      message: "",
      timestamp: new Date(0).toISOString(),
      parents: [],
    };
    const cacheKey = `${this.options.mapDir}\0${commitHash}\0${noteUid}`;
    const cached = COMMITTED_SNAPSHOT_CACHE.get(cacheKey);
    if (cached) return { commit, snapshot: cached };

    const source = await this.findSnapshotSourceAtCommit(commitHash, noteUid, currentNodeId);
    if (!source) return null;
    const { nodeId, label, markdown: rawMarkdown } = source;
    const assets = await this.options.assets.readHistoricalAssets(rawMarkdown, async (assetPath) => {
      const relative = assetPath.startsWith("./") ? assetPath.slice(2) : assetPath;
      return this.options.gitService.readBufferAtCommit(this.options.dirKey, commitHash, `nodes/${nodeId}/${relative}`);
    });
    const snapshot: CommittedNoteSnapshot = {
      nodeId,
      label,
      markdown: rawMarkdown,
      assets,
      contentHash: hashNoteMarkdown(rawMarkdown, assets.map((asset) => `${asset.path}:${asset.sha256}`).sort()),
    };
    if (COMMITTED_SNAPSHOT_CACHE.size >= COMMITTED_SNAPSHOT_CACHE_LIMIT) {
      const oldestKey = COMMITTED_SNAPSHOT_CACHE.keys().next().value;
      if (oldestKey !== undefined) COMMITTED_SNAPSHOT_CACHE.delete(oldestKey);
    }
    COMMITTED_SNAPSHOT_CACHE.set(cacheKey, snapshot);
    return { commit, snapshot };
  }

  /**
   * Locate the note's node record and Markdown at a commit. The common case
   * (node directory unchanged) reads node.json and note.md in parallel; a
   * renamed node directory falls back to grepping node.json records for the
   * immutable note UID.
   */
  private async findSnapshotSourceAtCommit(
    commitHash: string,
    noteUid: string,
    currentNodeId: string,
  ): Promise<{ readonly nodeId: string; readonly label: string; readonly markdown: string } | null> {
    const [currentJson, currentMarkdown] = await Promise.all([
      this.readUtf8AtCommit(commitHash, `nodes/${currentNodeId}/node.json`),
      this.readUtf8AtCommit(commitHash, `nodes/${currentNodeId}/note.md`),
    ]);
    const currentNode = currentJson === null ? null : parseNodeRecord(currentJson);
    if (currentNode?.note_uid === noteUid && currentNode.node_type === "page:note") {
      if (!isValidNodeId(currentNodeId) || currentMarkdown === null) return null;
      return { nodeId: currentNodeId, label: currentNode.label, markdown: currentMarkdown };
    }
    const files = await this.options.gitService.grepFilesAtCommit(this.options.dirKey, commitHash, noteUid, "nodes");
    for (const filePath of files) {
      if (!/^nodes\/[a-z]+(?:-[a-z]+)*\/node\.json$/.test(filePath)) continue;
      const content = await this.readUtf8AtCommit(commitHash, filePath);
      if (content === null) continue;
      const node = parseNodeRecord(content);
      if (node?.note_uid !== noteUid || node.node_type !== "page:note") continue;
      const nodeId = filePath.split("/")[1] ?? "";
      if (!isValidNodeId(nodeId)) return null;
      const markdown = await this.readUtf8AtCommit(commitHash, `nodes/${nodeId}/note.md`);
      return markdown === null ? null : { nodeId, label: node.label, markdown };
    }
    return null;
  }

  private async readUtf8AtCommit(commitHash: string, repositoryPath: string): Promise<string | null> {
    const bytes = await this.options.gitService.readBufferAtCommit(
      this.options.dirKey,
      commitHash,
      repositoryPath,
      20 * 1024 * 1024,
    );
    if (!bytes) return null;
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
  }

  private async readCurrentNode(target: NoteTarget): Promise<KnowledgeNode> {
    if (!isValidNodeId(target.nodeId)) throw new NoteHistoryServiceError("NOTE_NOT_FOUND", "笔记节点不存在");
    try {
      return await this.options.mapService.readNode(this.options.dirKey, target.nodeId);
    } catch {
      throw new NoteHistoryServiceError("NOTE_NOT_FOUND", "笔记节点不存在");
    }
  }

  private assertWritableTarget(node: KnowledgeNode, target: NoteTarget): void {
    if (isLinkNode(node)) throw new NoteHistoryServiceError("NOTE_READ_ONLY", "引用笔记不能写入历史");
    if (node.node_type !== "page:note" || node.note_uid !== target.noteUid) {
      throw new NoteHistoryServiceError("NOTE_NOT_FOUND", "笔记身份已变化");
    }
  }

  private toEntry(commit: GitPathCommitInfo, snapshot: CommittedNoteSnapshot, canRestore: boolean): NoteHistoryEntry {
    const metadata = parseNoteCommitMessage(commit.message);
    return {
      commit: commit.fullHash,
      parentCommit: commit.parents[0] ?? null,
      source: metadata.source,
      time: toSharedDateTime(commit.timestamp),
      summary: metadata.summary || "笔记内容版本",
      requestId: metadata.requestId,
      canRestore,
    };
  }
}

interface ParsedNodeRecord {
  readonly note_uid?: string;
  readonly node_type?: string;
  readonly label: string;
}

function parseNodeRecord(json: string): ParsedNodeRecord | null {
  try {
    const raw: unknown = JSON.parse(json);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    return {
      note_uid: typeof record.note_uid === "string" ? record.note_uid : undefined,
      node_type: typeof record.node_type === "string" ? record.node_type : undefined,
      label: typeof record.label === "string" ? record.label : "笔记",
    };
  } catch {
    return null;
  }
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
