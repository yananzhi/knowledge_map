import fse from "fs-extra";
import path from "node:path";
import {
  UserProfileSchema,
  StudentSchema,
  SubjectRecordSchema,
  ConceptOverrideSchema,
  InferredStudentSchema,
  emptyProfile,
  OVERRIDE_TTL_DAYS,
} from "@knowledge-world/shared";
import type {
  UserProfile,
  SubjectRecord,
  KnowledgePointNode,
  Student,
  EvidenceRef,
  InferredStudent,
} from "@knowledge-world/shared";
import type { KnowledgeNode, MasteryV3 } from "@knowledge-world/shared";
import { MapService } from "./map-service.js";
import { logWarn } from "./logger.js";
import { atomicRename } from "./concurrency/atomic-rename.js";
import {
  applyOverride,
  conceptEquals,
  dedupeAndCapEvidence,
  deriveMastery,
  deriveSignalFromRecentResults,
} from "./profile-derivations.js";
import { CurriculumService, isCurriculumProfileEnabled } from "./curriculum-service.js";

/**
 * ProfileService —— Profile 数据层核心（v2.3 详设，docs/profile/02-数据模型.md §4-§6）。
 *
 * reconcileProfile 流程：证据采集（mastery/quiz/wrongbook 三源）→ additive merge（茎叶分层）
 *   → 派生规则（时间衰减 + 证据优先）→ override 弱覆盖 → stats → 原子写（tmp→rename）。
 *   per-user 单飞：Map<userId, Promise>，进行中的 reconcile 复用同一 promise。
 *   per-user 写盘串行：reconcile 与 recordProbeEvidence 的「读→改→写」互斥（runExclusive）。
 *   失败不阻断：任何数据错误 catch + logWarn，返回上次有效值（或默认 profile）。
 */

export interface ProfileServiceOptions {
  /** 提供当前时间 ISO（测试注入，默认 new Date().toISOString()） */
  nowFn?: () => string;
  /** 惰性刷新阈值（毫秒，默认 5 分钟）——reconcile_at 距今超过该值则后台刷新 */
  staleMs?: number;
  /** 实验开关：强制启用跨科 Registry（测试注入，默认读环境变量 USE_CURRICULUM_PROFILE） */
  enableCurriculum?: boolean;
  /** 注入 CurriculumService（测试用，默认基于 mapService.dataDir 懒建） */
  curriculumService?: CurriculumService;
}

export interface SetOverrideOptions {
  subject: string;
  /** 叶子树路径，如 "分数.通分"（点分，按 name 逐段定位） */
  path: string;
  mastery: "mastered" | "learning" | "weak";
  reason?: string;
  ttlSeconds?: number;
}

export interface ClearOverrideOptions {
  subject: string;
  path: string;
}

/** 单条前置诊断证据（09 §6.3：问卷批量判定后逐概念写入） */
export interface ProbeEvidenceEntry {
  /** 概念名（trim 后匹配，conceptEquals 语义） */
  concept: string;
  signal: EvidenceRef["signal"];
  /** 判定说明，如 "自述未学"、"问卷第1题未答对" */
  note?: string | null;
  /** 证据来源标签，默认 "前置诊断"（可传 "前置诊断：勾股定理" 带目标语境） */
  source_label?: string;
}

export interface RecordProbeEvidenceOptions {
  /** 学科名（Agent 按学科归属表传入；未命中则新建学科） */
  subject: string;
  entries: ProbeEvidenceEntry[];
  /** 证据时间（整批共用，默认 nowFn） */
  at?: string;
}

type FullMapNodes = Awaited<ReturnType<MapService["readFullMap"]>>["nodes"];

interface BuildContext {
  /** subject 内所有"茎"节点按 label 索引（相遇规则用：concept 名 == 某 map 节点 label → 并入该节点） */
  treeNames: Map<string, KnowledgePointNode>;
  /** subject 内虚拟叶子（concept 名 → 叶），保证树不交叉 */
  virtualLeaves: Map<string, KnowledgePointNode>;
  /** map 节点 id → 其"茎"树节点（收集容器） */
  nodeTree: Map<string, KnowledgePointNode>;
}

export class ProfileService {
  private readonly mapService: MapService;
  private readonly nowFn: () => string;
  private readonly staleMs: number;
  private readonly enableCurriculumOverride?: boolean;
  private readonly curriculumService: CurriculumService;
  /** per-user 单飞：进行中的 reconcile 复用同一 promise */
  private readonly inflight = new Map<string, Promise<UserProfile>>();
  /** per-user 写盘串行队列：reconcile / recordProbeEvidence 的「读→改→写」段互斥执行 */
  private readonly writeQueue = new Map<string, Promise<unknown>>();

  constructor(mapService: MapService, opts: ProfileServiceOptions = {}) {
    this.mapService = mapService;
    this.nowFn = opts.nowFn ?? (() => new Date().toISOString());
    this.staleMs = opts.staleMs ?? 5 * 60 * 1000;
    this.enableCurriculumOverride = opts.enableCurriculum;
    this.curriculumService = opts.curriculumService ?? new CurriculumService(this.mapService.dataDir);
  }

  private shouldUseCurriculum(): boolean {
    if (this.enableCurriculumOverride !== undefined) return this.enableCurriculumOverride;
    return isCurriculumProfileEnabled();
  }

  // --------------------------------------------------------------------------
  // 内部路径 / IO
  // --------------------------------------------------------------------------

  private profilePath(userId: string): string {
    return path.join(this.mapService.dataDir, userId, "profile.json");
  }

  private async readProfileSafe(userId: string): Promise<UserProfile | null> {
    const filePath = this.profilePath(userId);
    try {
      if (!(await fse.pathExists(filePath))) return null;
      const raw = await fse.readJson(filePath);
      return UserProfileSchema.parse(raw);
    } catch (err) {
      logWarn("profile-service: profile.json unreadable (treated as missing)", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /** 原子写：tmp 写入 → rename 替换。
   *  Windows：目标被并发读取（轮询/杀软扫描）时 rename 会 EPERM/EBUSY——限时重试后仍失败才抛出。
   *  重试窗口与裸 rename 语义统一在 concurrency/atomic-rename.ts（旧实现用 fse.move：
   *  overwrite 先 remove 再 rename，既有文件消失窗口，remove 失败时又完全不走重试）。 */
  private async atomicWrite(userId: string, profile: UserProfile): Promise<void> {
    const parsed = UserProfileSchema.parse(profile);
    const target = this.profilePath(userId);
    const tmp = `${target}.tmp`;
    await fse.ensureDir(path.dirname(target));
    await fse.writeJson(tmp, parsed, { spaces: 2 });
    await atomicRename(tmp, target);
  }

  // --------------------------------------------------------------------------
  // reconcile（单飞 + 失败不阻断）
  // --------------------------------------------------------------------------

  async reconcileProfile(userId: string, opts: { force?: boolean } = {}): Promise<UserProfile> {
    // 单飞：已有进行中的 reconcile 直接复用（不并行跑两次）
    void opts.force; // 当前实现 reconcile 总是重算；force 为未来「跳过近期重算」预留
    const flight = this.inflight.get(userId);
    if (flight) return flight;
    // runExclusive：与其他「读→改→写」段（recordProbeEvidence）按 per-user 串行，
    // 避免写盘窗口内互相覆盖（见 runExclusive 注释）
    const promise = this.runExclusive(userId, () => this.doReconcile(userId)).finally(
      () => this.inflight.delete(userId),
    );
    this.inflight.set(userId, promise);
    return promise;
  }

  /**
   * per-user 写盘串行段：reconcile / recordProbeEvidence 的「读→改→写」整体互斥执行。
   * 若只单飞 reconcile 自身，record 在「reconcile 完成→record 写盘」窗口内并发启动的
   * reconcile 会基于写盘前的旧档重算并后写覆盖 → 丢 probe 证据（丢更新）；反之 record
   * 的写盘也会覆盖并发 reconcile 的结果。串行化后后写者必读到先写者的落盘结果。
   */
  private runExclusive<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.writeQueue.get(userId) ?? Promise.resolve();
    const next = prev.then(fn, fn); // 无论前一段成败都继续（失败兜底由各段内部负责）
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.writeQueue.set(userId, tail);
    void tail.finally(() => {
      if (this.writeQueue.get(userId) === tail) this.writeQueue.delete(userId);
    });
    return next;
  }

  private async doReconcile(userId: string): Promise<UserProfile> {
    try {
      const existing = await this.readProfileSafe(userId);
      const fresh = await this.buildFreshProfile(userId);
      const merged = mergeProfile(existing, fresh);
      const now = this.nowFn();
      recomputeProfile(merged, now);
      for (const subject of merged.subjects) {
        subject.stats.weak_count = countWeakLeaves(subject.knowledge_tree);
      }
      // 每次 reconcile 后若 student 核心字段缺失，尝试刷新 AI 推断（启发式，不调 LLM）
      const inferredNext = deriveInferredStudent(merged, now);
      if (shouldUpdateInferred(merged, inferredNext, now)) {
        merged.inferred_student = inferredNext;
      }
      merged.reconcile_at = now;
      merged.updated_at = now;
      await this.atomicWrite(userId, merged);
      return merged;
    } catch (err) {
      // 失败不阻断主流程：logWarn + 返回上次有效值（无则默认 profile），下次触发重试
      logWarn("profile-service: reconcileProfile failed — returning last-known-good", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
      return (await this.readProfileSafe(userId)) ?? emptyProfile();
    }
  }

  // --------------------------------------------------------------------------
  // 证据采集 → 茎叶树构建
  // --------------------------------------------------------------------------

  private async buildFreshProfile(userId: string): Promise<UserProfile> {
    // 实验分支：跨科 Registry 模式 — 按真实学科依赖建树，map 仅作证据源
    if (this.shouldUseCurriculum()) {
      try {
        const curriculum = await this.curriculumService.load();
        if (curriculum && curriculum.concepts.length > 0) {
          const fromCurriculum = await this.buildFreshProfileFromCurriculum(userId, curriculum);
          if (fromCurriculum) return fromCurriculum;
        }
      } catch (err) {
        logWarn("profile-service: curriculum build failed, falling back to map", {
          userId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const fullMap = await this.mapService.readFullMap(userId);
    const nodes = fullMap.nodes;
    const profile = emptyProfile();
    for (const subjectRef of fullMap.children) {
      const subjectNode = nodes[subjectRef.id];
      if (!subjectNode) continue;
      const subject = await this.buildSubject(userId, subjectRef.id, subjectRef.label, nodes);
      profile.subjects.push(subject);
    }
    return profile;
  }

  /** 跨科 Registry 建 profile：学科/知识点来自 curriculum，证据仍从 map 节点采集，试卷节点不自成知识点 */
  private async buildFreshProfileFromCurriculum(
    userId: string,
    curriculum: import("./curriculum-service.js").CurriculumFile,
  ): Promise<UserProfile | null> {
    const fullMap = await this.mapService.readFullMap(userId);
    const nodes = fullMap.nodes;
    const profile = emptyProfile();

    // 按 subject 分组建 SubjectRecord，每学科的 knowledge_tree 为 curriculum 概念平铺
    const bySubject = new Map<string, import("./curriculum-service.js").CurriculumConcept[]>();
    for (const c of curriculum.concepts) {
      const key = c.subject.trim();
      if (!bySubject.has(key)) bySubject.set(key, []);
      bySubject.get(key)!.push(c);
    }

    for (const [subjectName, concepts] of bySubject) {
      const ctx: BuildContext = { treeNames: new Map(), virtualLeaves: new Map(), nodeTree: new Map() };
      const subject: SubjectRecord = {
        name: subjectName,
        stats: { node_count: 0, learned_count: 0, weak_count: 0, quizzes: 0 },
        knowledge_tree: [],
      };
      // 扁平建叶：每个 curriculum 概念一个叶子（跨科依赖通过后续 quiz 证据的 concept 名自然对齐）
      for (const c of concepts) {
        const leaf = treeNodeFromLabel(c.concept);
        registerTreeName(ctx, c.concept, leaf, subjectName);
        subject.knowledge_tree.push(leaf);
      }

      // 证据：遍历所有 map 节点（不论学科归属），把三源证据挂到 curriculum 叶子上；试卷节点本身不建树但仍产证据
      for (const nodeId of Object.keys(nodes)) {
        const container = subject.knowledge_tree;
        // 为该学科收集：只当证据的 concept 命中该学科的 curriculum 叶子时才挂上（跨科概念如物理依赖数学会挂到数学学科的对应叶子）
        await this.collectEvidenceFromNode(userId, nodeId, container, ctx, nodes);
      }

      // stats：node_count/learned_count 仍来自 map（该学科下现有节点），quizzes 来自 map 全量
      const subjectNodeId = fullMap.children.find((c) => c.label === subjectName)?.id;
      if (subjectNodeId) {
        const mapNodeIds = collectSubtreeNodeIds(nodes, subjectNodeId);
        subject.stats.node_count = mapNodeIds.length;
        subject.stats.learned_count = mapNodeIds.filter((id) => (nodes[id]?.status ?? "unvisited") !== "unvisited").length;
        for (const id of mapNodeIds) {
          if (await this.mapService.readQuizEvaluation(userId, id)) subject.stats.quizzes++;
        }
      } else {
        // curriculum 学科在 map 中尚无节点：stats 保持 0，仍保留知识树供前置探测
        subject.stats.node_count = 0;
      }

      profile.subjects.push(subject);
    }

    // 保留 map 中存在但 curriculum 未覆盖的学科（additive，避免丢用户自建学科）
    const curriculumSubjects = new Set(bySubject.keys());
    for (const subjectRef of fullMap.children) {
      if (curriculumSubjects.has(subjectRef.label)) continue;
      const subjectNode = nodes[subjectRef.id];
      if (!subjectNode) continue;
      const subject = await this.buildSubject(userId, subjectRef.id, subjectRef.label, nodes);
      profile.subjects.push(subject);
    }

    return profile;
  }

  private async buildSubject(
    userId: string,
    subjectNodeId: string,
    subjectName: string,
    nodes: FullMapNodes,
  ): Promise<SubjectRecord> {
    const ctx: BuildContext = { treeNames: new Map(), virtualLeaves: new Map(), nodeTree: new Map() };
    const subject: SubjectRecord = {
      name: subjectName,
      stats: { node_count: 0, learned_count: 0, weak_count: 0, quizzes: 0 },
      knowledge_tree: [],
    };

    const subjectNode = nodes[subjectNodeId];

    // Phase 1：茎 —— 镜像 map 子树建树节点（subject 自身是 SubjectRecord，children 即知识树根）
    // 实验：试卷/错题本节点不自成知识点茎（只作证据源）
    for (const childId of subjectNode?.children ?? []) {
      const childNode = nodes[childId];
      if (!childNode) continue;
      if (isQuizLikeNode(childNode)) continue;
      const tree = treeNodeFromLabel(childNode.label);
      registerTreeName(ctx, childNode.label, tree, subjectName);
      ctx.nodeTree.set(childId, tree);
      subject.knowledge_tree.push(tree);
      await this.buildTreeBranch(userId, childId, tree, ctx, nodes);
    }

    // Phase 2：叶 —— 从 subject 自身及所有后代节点采集证据
    await this.collectEvidenceFromNode(userId, subjectNodeId, subject.knowledge_tree, ctx, nodes);
    for (const childId of subjectNode?.children ?? []) {
      const childNode = nodes[childId];
      if (!childNode) continue;
      if (isQuizLikeNode(childNode)) {
        // 试卷节点不建茎，但其 evidence 挂到学科根（虚拟叶）
        await this.collectEvidenceFromNode(userId, childId, subject.knowledge_tree, ctx, nodes);
        // 仍需遍历其子树（如有）
        const quizNode = nodes[childId];
        for (const grandId of quizNode?.children ?? []) {
          await this.collectEvidenceBranch(userId, grandId, ctx, nodes);
        }
        continue;
      }
      await this.collectEvidenceBranch(userId, childId, ctx, nodes);
    }

    // stats（node_count/learned_count/quizzes 来自当前 map；weak_count 在 merge 后由 doReconcile 重算）
    const mapNodeIds = collectSubtreeNodeIds(nodes, subjectNodeId);
    subject.stats.node_count = mapNodeIds.length;
    subject.stats.learned_count = mapNodeIds.filter(
      (id) => (nodes[id]?.status ?? "unvisited") !== "unvisited",
    ).length;
    for (const id of mapNodeIds) {
      if (await this.mapService.readQuizEvaluation(userId, id)) subject.stats.quizzes++;
    }

    return subject;
  }

  private async buildTreeBranch(
    userId: string,
    mapNodeId: string,
    treeNode: KnowledgePointNode,
    ctx: BuildContext,
    nodes: FullMapNodes,
  ): Promise<void> {
    void userId;
    const node = nodes[mapNodeId];
    for (const childId of node?.children ?? []) {
      const childNode = nodes[childId];
      if (!childNode) continue;
      if (isQuizLikeNode(childNode)) continue;
      const childTree = treeNodeFromLabel(childNode.label);
      registerTreeName(ctx, childNode.label, childTree, node?.label ?? "?");
      ctx.nodeTree.set(childId, childTree);
      treeNode.children.push(childTree);
      await this.buildTreeBranch(userId, childId, childTree, ctx, nodes);
    }
  }

  private async collectEvidenceBranch(
    userId: string,
    mapNodeId: string,
    ctx: BuildContext,
    nodes: FullMapNodes,
  ): Promise<void> {
    const container = ctx.nodeTree.get(mapNodeId)?.children ?? [];
    await this.collectEvidenceFromNode(userId, mapNodeId, container, ctx, nodes);
    const node = nodes[mapNodeId];
    for (const childId of node?.children ?? []) {
      await this.collectEvidenceBranch(userId, childId, ctx, nodes);
    }
  }

  /** 对单个 map 节点采集三类证据（mastery / quiz / wrongbook）到其"收集容器" */
  private async collectEvidenceFromNode(
    userId: string,
    mapNodeId: string,
    container: KnowledgePointNode[],
    ctx: BuildContext,
    nodes: FullMapNodes,
  ): Promise<void> {
    const node = nodes[mapNodeId];
    if (!node) return;
    const collecting = container;

    // 1. mastery.json concepts（V3 concepts[]）→ 每 concept 一个证据点
    const concepts = (node as KnowledgeNode & Partial<MasteryV3>).concepts ?? [];
    for (const rec of concepts) {
      const leaf = resolveLeaf(ctx, rec.concept, collecting);
      if (!leaf) continue;
      leaf.evidence.push({
        source: "mastery",
        source_label: node.label,
        at: rec.last_assessed_at,
        signal: rec.status,
        note: rec.note,
      });
    }

    // 2. quiz-evaluation：每道含该 concept 且提交过的题一个点，signal 由近五次窗口判定
    const quiz = await this.mapService.readQuizEvaluation(userId, mapNodeId);
    if (quiz) {
      for (const qr of quiz.evaluation.question_results) {
        if (!Array.isArray(qr.recent_results) || qr.recent_results.length === 0) continue; // 无历史不产生点
        const signal = deriveSignalFromRecentResults(qr.recent_results);
        if (!signal) continue;
        for (const concept of qr.concepts) {
          const leaf = resolveLeaf(ctx, concept, collecting);
          if (!leaf) continue;
          leaf.evidence.push({
            source: "quiz",
            source_label: node.label,
            at: quiz.taken_at,
            signal,
            note: null,
          });
        }
      }
    }

    // 3. wrongbook entries（concept 匹配）→ weak
    const wrongbook = await this.mapService.readWrongbook(userId, mapNodeId);
    if (wrongbook) {
      for (const entry of wrongbook.entries) {
        const leaf = resolveLeaf(ctx, entry.concept, collecting);
        if (!leaf) continue;
        leaf.evidence.push({
          source: "wrongbook",
          source_label: node.label,
          at: entry.last_wrong_at,
          signal: "weak",
          note: null,
        });
      }
    }
  }

  // --------------------------------------------------------------------------
  // 读画像（depth/scope 按需加载 + 惰性兜底）
  // --------------------------------------------------------------------------

  async getProfile(
    userId: string,
    opts: {
      depth?: 1 | 2 | 3;
      scope?: { subject?: string; topic?: string };
      reconcile?: boolean;
    } = {},
  ): Promise<Partial<UserProfile>> {
    const depth = opts.depth ?? 1;
    if (opts.reconcile === true) {
      await this.reconcileProfile(userId);
    } else {
      this.refreshIfStale(userId);
    }
    let profile = await this.readProfileSafe(userId);
    if (!profile) profile = await this.reconcileProfile(userId);
    return projectProfile(profile, depth, opts.scope);
  }

  /** 惰性兜底（触发点 #6）：reconcile_at 距今超过阈值 → 后台 fire-and-forget 刷新。
   *  使用注入时钟 this.nowFn() 而非 Date.now()，保证测试确定性。 */
  private refreshIfStale(userId: string): void {
    void (async () => {
      try {
        const profile = await this.readProfileSafe(userId);
        if (!profile) return;
        const now = Date.parse(this.nowFn());
        const stale =
          !profile.reconcile_at ||
          now - Date.parse(profile.reconcile_at) > this.staleMs;
        if (stale) await this.reconcileProfile(userId);
      } catch (err) {
        logWarn("profile-service: background refresh failed", {
          userId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  }

  // --------------------------------------------------------------------------
  // 可查看可修改（student / override）
  // --------------------------------------------------------------------------

  async patchStudent(userId: string, patch: Partial<Student>): Promise<UserProfile> {
    // 归一化：trim 后空串→undefined，self_description 超长由 Zod 拒绝
    const normalized: Record<string, unknown> = { ...patch };
    for (const key of ["grade", "self_description"] as const) {
      const v = normalized[key];
      if (typeof v === "string") {
        const trimmed = v.trim();
        normalized[key] = trimmed.length === 0 ? undefined : trimmed;
      }
    }
    const validated = StudentSchema.partial().parse(normalized);
    // undefined 字段不覆盖已有值（保持 additive）
    const cleaned: Partial<Student> = {};
    for (const [k, v] of Object.entries(validated)) {
      if (v !== undefined) (cleaned as Record<string, unknown>)[k] = v;
    }
    // 空串归一后被过滤，若 patch 全为空则不写盘（且不触发 reconcile 创建副作用）
    if (Object.keys(cleaned).length === 0) {
      const existing = await this.readProfileSafe(userId);
      if (existing) return existing;
      // 无既有 profile 且空 patch：返回空 profile 不落盘，避免无意义创建
      return emptyProfile();
    }
    return this.runExclusive(userId, async () => {
      let profile = await this.readProfileSafe(userId);
      if (!profile) profile = await this.doReconcile(userId);
      profile.student = { ...profile.student, ...cleaned };
      // 若用户补齐了核心字段，可保留 inferred 供展示但不再以 inferred 补位（展示层融合时 student 优先）
      profile.updated_at = this.nowFn();
      await this.atomicWrite(userId, profile);
      return profile;
    });
  }

  /** 供 quiz 触发：若 student 核心字段缺失，则刷新 inferred_student（启发式，失败不抛） */
  async maybeRefreshInferred(userId: string): Promise<UserProfile | null> {
    try {
      let profile = await this.readProfileSafe(userId);
      if (!profile) profile = await this.reconcileProfile(userId);
      const now = this.nowFn();
      const next = deriveInferredStudent(profile, now);
      const shouldUpdate = shouldUpdateInferred(profile, next, now);
      if (!shouldUpdate || !next) return profile;
      profile.inferred_student = next;
      profile.updated_at = now;
      await this.atomicWrite(userId, profile);
      return profile;
    } catch (err) {
      logWarn("profile-service: maybeRefreshInferred failed", { userId, err: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  async setOverride(userId: string, opts: SetOverrideOptions): Promise<UserProfile> {
    const profile = await this.reconcileProfile(userId);
    const leaf = findLeafByPath(profile, opts.subject, opts.path);
    if (!leaf) {
      throw new Error(`profile-service: override target not found: ${opts.subject} / ${opts.path}`);
    }
    if (!["mastered", "learning", "weak"].includes(opts.mastery)) {
      throw new Error(`profile-service: illegal override mastery "${opts.mastery}"`);
    }
    leaf.override = ConceptOverrideSchema.parse({
      mastery: opts.mastery,
      ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
      set_at: this.nowFn(),
      ttl_seconds: opts.ttlSeconds ?? OVERRIDE_TTL_DAYS * 86400,
    });
    // 刚写入的 override 必在有效期内 → 立即生效（override 完胜）
    leaf.mastery = leaf.override.mastery;
    leaf.overridden = true;
    profile.updated_at = this.nowFn();
    await this.atomicWrite(userId, profile);
    return profile;
  }

  async clearOverride(userId: string, opts: ClearOverrideOptions): Promise<UserProfile> {
    const profile = await this.reconcileProfile(userId);
    const leaf = findLeafByPath(profile, opts.subject, opts.path);
    if (!leaf) {
      throw new Error(`profile-service: override target not found: ${opts.subject} / ${opts.path}`);
    }
    leaf.override = null;
    leaf.overridden = false;
    const derived = deriveMastery(leaf.evidence);
    leaf.mastery = derived.mastery;
    leaf.last_assessed_at = derived.lastAssessedAt;
    profile.updated_at = this.nowFn();
    await this.atomicWrite(userId, profile);
    return profile;
  }

  /**
   * 记录前置诊断问卷证据（09 §6.3）：批量写 probe 证据点并重算受影响叶子。
   * 内部先 reconcile 拿最新档案（含 map 茎/叶，无档案时冷启动从 map 重建），再写入
   * probe 证据——保证相遇规则（concept 命中茎）与既有证据合并正确。
   * probe 证据靠 additive merge 跨 reconcile 保留（map 无对应节点的叶整叶保留，
   * source 保持 "probe"；节点出现后同名命中合并，source 回归 "map"）。
   * 「reconcile→改→写」整体作为 per-user 串行段执行（runExclusive）：若只单飞
   * reconcile 自身，写盘窗口内并发 reconcile 会基于旧档重算后覆盖 → 丢 probe 证据。
   */
  async recordProbeEvidence(userId: string, opts: RecordProbeEvidenceOptions): Promise<UserProfile> {
    const subjectName = opts.subject.trim();
    if (!subjectName) {
      throw new Error("profile-service: recordProbeEvidence requires a non-empty subject");
    }
    const entries = opts.entries.filter((e) => {
      if (e.concept.trim()) return true;
      logWarn("profile-service: recordProbeEvidence skipping empty concept", { userId, subject: subjectName });
      return false;
    });
    if (entries.length === 0) {
      return (await this.readProfileSafe(userId)) ?? emptyProfile();
    }
    const at = opts.at ?? this.nowFn();
    const now = this.nowFn();
    return this.runExclusive(userId, async () => {
      // 沿用 setOverride/clearOverride 模式：先 reconcile 拿最新档案（段内直接调
      // doReconcile，避免经 reconcileProfile 再入串行队列造成自等待）
      const profile = await this.doReconcile(userId);
      let subject = profile.subjects.find((s) => s.name === subjectName);
      if (!subject) {
        subject = SubjectRecordSchema.parse({ name: subjectName });
        profile.subjects.push(subject);
      }
      for (const entry of entries) {
        const concept = entry.concept.trim();
        const evidence: EvidenceRef = {
          source: "probe",
          source_label: entry.source_label?.trim() || "前置诊断",
          at,
          signal: entry.signal,
          note: entry.note ?? null,
        };
        let node = findNodeByName(subject.knowledge_tree, concept);
        if (!node) {
          node = { ...treeNodeFromLabel(concept), source: "probe" };
          subject.knowledge_tree.push(node);
        }
        // 追加到既有证据之后：同 at 时刻后写入的判定视为最新（与 quiz 采集的题目
        // 顺序语义一致——同批同概念多题时后一题的 signal 作 latest）；不同 at 时
        // dedupe 内部按时间排序不受影响
        node.evidence = dedupeAndCapEvidence([...node.evidence, evidence]);
        const applied = applyOverride(deriveMastery(node.evidence), node.override, now);
        node.mastery = applied.mastery;
        node.overridden = applied.overridden;
        node.last_assessed_at = applied.lastAssessedAt;
      }
      subject.stats.weak_count = countWeakLeaves(subject.knowledge_tree);
      profile.updated_at = now;
      await this.atomicWrite(userId, profile);
      return profile;
    });
  }
}

// ----------------------------------------------------------------------------
// 模块级纯逻辑（可单测）
// ----------------------------------------------------------------------------

/** 试卷/错题本节点不自成知识点（实验：只作证据源） */
function isQuizLikeNode(node: { node_type?: string; label?: string }): boolean {
  const t = (node.node_type ?? "").trim();
  if (t === "page:quiz" || t === "page:wrongbook") return true;
  // 兼容：部分历史节点无 node_type 但 id/label 含 test-verify / quiz 关键字
  const label = (node.label ?? "").toLowerCase();
  if (label.includes("test-verify") || label === "test-verify-123") return true;
  return false;
}

function treeNodeFromLabel(label: string): KnowledgePointNode {
  return {
    name: label.trim(),
    mastery: "unknown",
    overridden: false,
    note: null,
    last_assessed_at: null,
    evidence: [],
    override: null,
    source: "map",
    children: [],
  };
}

function registerTreeName(ctx: BuildContext, label: string, node: KnowledgePointNode, subjectName: string): void {
  const key = label.trim();
  if (ctx.treeNames.has(key)) {
    logWarn("profile-service: duplicate tree label within subject (first wins)", { subject: subjectName, label });
    return;
  }
  ctx.treeNames.set(key, node);
}

/** 相遇规则：concept 名 == 某 map 节点 label → 并入该节点（既作目录又作叶子）；
 *  否则创建/复用虚拟叶子挂到收集容器。同 subject 内 concept 名唯一（树不交叉）。
 *  调用方需保证 conceptName 非空（trim 后为空的数据按跳过处理）。 */
function resolveLeaf(ctx: BuildContext, conceptName: string, container: KnowledgePointNode[]): KnowledgePointNode | null {
  const key = conceptName.trim();
  if (!key) return null; // 空概念名属脏数据，跳过（不产生叶/证据）
  const treeHit = ctx.treeNames.get(key);
  if (treeHit) return treeHit;
  let leaf = ctx.virtualLeaves.get(key);
  if (!leaf) {
    leaf = treeNodeFromLabel(key);
    ctx.virtualLeaves.set(key, leaf);
    container.push(leaf);
  }
  return leaf;
}

/** 全树按概念名查节点（含茎；conceptEquals：trim + 精确匹配），未命中返回 null */
function findNodeByName(nodes: KnowledgePointNode[], name: string): KnowledgePointNode | null {
  for (const node of nodes) {
    if (conceptEquals(node.name, name)) return node;
    const hit = findNodeByName(node.children, name);
    if (hit) return hit;
  }
  return null;
}

function collectSubtreeNodeIds(nodes: FullMapNodes, rootId: string): string[] {
  const result: string[] = [rootId];
  const node = nodes[rootId];
  for (const childId of node?.children ?? []) {
    if (nodes[childId]) result.push(...collectSubtreeNodeIds(nodes, childId));
  }
  return result;
}

/** additive merge：从 existing 并入 fresh，保留学习历史 + 用户编辑 + override 残留 */
function mergeProfile(existing: UserProfile | null, fresh: UserProfile): UserProfile {
  if (!existing) return fresh;
  // student / inferred_student 字段用户编辑/AI推断，reconcile 永不覆盖
  fresh.student = existing.student;
  fresh.inferred_student = existing.inferred_student as typeof fresh.inferred_student;

  const freshBySubject = new Map(fresh.subjects.map((s) => [s.name, s]));
  for (const prev of existing.subjects) {
    const current = freshBySubject.get(prev.name);
    if (!current) {
      // 学科已从 map 移除 → 整体保留（additive），其叶子标为 history。
      // map 派生计数归零（该学科在当前 map 中无节点）；weak_count 由 doReconcile 统一重算。
      const kept = structuredClone(prev);
      markHistory(kept.knowledge_tree);
      kept.stats = { ...kept.stats, node_count: 0, learned_count: 0, quizzes: 0 };
      fresh.subjects.push(kept);
      continue;
    }
    mergeSubject(current, prev);
  }
  return fresh;
}

function mergeSubject(fresh: SubjectRecord, prev: SubjectRecord): void {
  // mastery_summary 是 LLM 写入，reconcile 只读保留（确定性操作不覆盖）
  if (!fresh.mastery_summary && prev.mastery_summary) fresh.mastery_summary = prev.mastery_summary;

  const freshIndex = new Map<string, KnowledgePointNode>();
  collectByName(fresh.knowledge_tree, freshIndex);

  // collectLeaves 是 DFS 前序遍历 prev 全树
  for (const prevLeaf of collectLeaves(prev.knowledge_tree)) {
    const target = freshIndex.get(prevLeaf.name);
    if (target) {
      // 改名/移位后仍按概念名命中 → 合并数据到 fresh 目标（override 随叶保留不失效）
      if (target.override == null && prevLeaf.override != null) target.override = prevLeaf.override;
      target.evidence = dedupeAndCapEvidence([...prevLeaf.evidence, ...target.evidence]);
      if (target.note == null && prevLeaf.note != null) target.note = prevLeaf.note;
      continue;
    }
    // 不在 fresh：map 已删。仅保留带学习数据的节点（证据/override/note 任一非空），
    // 作为扁平历史叶挂学科根；纯结构分支（无学习数据）不保留。
    if (prevLeaf.evidence.length === 0 && prevLeaf.override == null && prevLeaf.note == null) continue;
    const kept = structuredClone(prevLeaf);
    kept.children = [];
    // 仅 map 来源降级 history；probe 来源（map 无对应节点的诊断叶）保持原值（09 §9.2）
    kept.source = prevLeaf.source === "map" ? "history" : prevLeaf.source;
    fresh.knowledge_tree.push(kept);
    freshIndex.set(kept.name, kept);
  }
}

/** 全树重算 mastery/overridden/last_assessed_at（evidence → 派生 → override 弱覆盖） */
function recomputeProfile(profile: UserProfile, now: string): void {
  for (const subject of profile.subjects) {
    recomputeTree(subject.knowledge_tree, now);
  }
}

function recomputeTree(nodes: KnowledgePointNode[], now: string): void {
  for (const node of nodes) {
    const capped = dedupeAndCapEvidence(node.evidence);
    node.evidence = capped;
    const derived = deriveMastery(capped);
    const applied = applyOverride(derived, node.override, now);
    node.mastery = applied.mastery;
    node.overridden = applied.overridden;
    node.last_assessed_at = applied.lastAssessedAt;
    recomputeTree(node.children, now);
  }
}

function countWeakLeaves(nodes: KnowledgePointNode[]): number {
  let count = 0;
  for (const node of nodes) {
    if (node.mastery === "weak") count++;
    count += countWeakLeaves(node.children);
  }
  return count;
}

function collectLeaves(nodes: KnowledgePointNode[], out: KnowledgePointNode[] = []): KnowledgePointNode[] {
  for (const node of nodes) {
    out.push(node);
    collectLeaves(node.children, out);
  }
  return out;
}

function collectByName(nodes: KnowledgePointNode[], map: Map<string, KnowledgePointNode>): void {
  for (const node of nodes) {
    map.set(node.name, node);
    collectByName(node.children, map);
  }
}

function markHistory(nodes: KnowledgePointNode[]): void {
  for (const node of nodes) {
    // 仅 map 来源降级 history；probe 来源（诊断产生、map 无对应节点）不误标（09 §9.2）
    if (node.source === "map") node.source = "history";
    markHistory(node.children);
  }
}

function findLeafByPath(profile: UserProfile, subjectName: string, path: string): KnowledgePointNode | null {
  const subject = profile.subjects.find((s) => s.name === subjectName);
  if (!subject) return null;
  const segments = path.split(".").map((s) => s.trim()).filter((s) => s.length > 0);
  let current: KnowledgePointNode[] = subject.knowledge_tree;
  let found: KnowledgePointNode | null = null;
  for (const segment of segments) {
    found = current.find((n) => n.name === segment) ?? null;
    if (!found) return null;
    current = found.children;
  }
  return found;
}

// ----------------------------------------------------------------------------
// AI 推断（启发式 MVP，不调 LLM，确定性可单测）
// ----------------------------------------------------------------------------

/** 推断 TTL：7 天内不重复推断（除非 weak/quizzes 信号变化） */
const INFERRED_STALE_MS = 7 * 24 * 3600 * 1000;

export function deriveInferredStudent(profile: UserProfile, now: string): InferredStudent | null {
  const hasLevel = !!profile.student.level;
  const hasGrade = typeof profile.student.grade === "string" && profile.student.grade.trim().length > 0;
  const hasDesc = typeof profile.student.self_description === "string" && profile.student.self_description.trim().length > 0;
  // 用户已完整填写则无需推断
  if (hasLevel && hasGrade && hasDesc) return null;

  const totalWeak = profile.subjects.reduce((s, sub) => s + (sub.stats.weak_count ?? 0), 0);
  const totalQuizzes = profile.subjects.reduce((s, sub) => s + (sub.stats.quizzes ?? 0), 0);
  const learned = profile.subjects.reduce((s, sub) => s + (sub.stats.learned_count ?? 0), 0);
  if (totalQuizzes === 0 && totalWeak === 0 && learned === 0) return null;

  const parts: string[] = [];
  if (totalWeak > 0) parts.push(`检测到${totalWeak}个薄弱点`);
  if (totalQuizzes > 0) parts.push(`已完成${totalQuizzes}次测验`);
  if (learned > 0) parts.push(`已学${learned}个主题`);
  const self_description = `AI推断：${parts.join("，")}。建议针对薄弱点加强练习。`;

  const patch: Record<string, unknown> = {
    inferred_at: now,
    reason: "heuristic: quiz signals",
    self_description,
  };
  // 仅当 student 缺对应字段时才推断该字段（避免覆盖用户已填）
  if (!hasLevel && totalWeak > 3) patch["preferred_difficulty"] = "easy";
  else if (!profile.student.preferred_difficulty && totalWeak === 0 && totalQuizzes > 2) patch["preferred_difficulty"] = "medium";

  return InferredStudentSchema.parse(patch);
}

export function shouldUpdateInferred(
  profile: UserProfile,
  next: InferredStudent | null,
  now: string,
): boolean {
  if (!next) return false;
  const cur = profile.inferred_student;
  if (!cur) return true;
  const age = Date.parse(now) - Date.parse(cur.inferred_at);
  if (Number.isNaN(age)) return true;
  if (age >= INFERRED_STALE_MS) return true;
  // 信号变化（薄弱点文案不同）则更新
  if (cur.self_description !== next.self_description) return true;
  if (cur.preferred_difficulty !== next.preferred_difficulty) return true;
  return false;
}

// ----------------------------------------------------------------------------
// getProfile 投影（depth/scope 按需加载）
// ----------------------------------------------------------------------------

function projectProfile(
  profile: UserProfile,
  depth: 1 | 2 | 3,
  scope?: { subject?: string; topic?: string },
): Partial<UserProfile> {
  const subjects: SubjectRecord[] = [];
  const scopedSubject = scope?.subject;
  for (const subject of profile.subjects) {
    if (scopedSubject && subject.name !== scopedSubject) {
      subjects.push(toDepth1(subject));
      continue;
    }
    if (depth >= 3 && scopedSubject === subject.name && scope?.topic) {
      subjects.push(projectTopic(subject, scope.topic));
      continue;
    }
    subjects.push(depth >= 2 ? toDepth2(subject) : toDepth1(subject));
  }
  return {
    _version: profile._version,
    student: profile.student,
    inferred_student: profile.inferred_student as UserProfile["inferred_student"],
    subjects,
    reconcile_at: profile.reconcile_at,
    updated_at: profile.updated_at,
  };
}

function toDepth1(subject: SubjectRecord): SubjectRecord {
  return { name: subject.name, stats: subject.stats, knowledge_tree: [] };
}

/** depth2：学科名 + 统计 + mastery_summary + 主题名（L3 去 evidence/override/详情） */
function toDepth2(subject: SubjectRecord): SubjectRecord {
  return {
    name: subject.name,
    stats: subject.stats,
    mastery_summary: subject.mastery_summary,
    knowledge_tree: subject.knowledge_tree.map(stripToTopicNames),
  };
}

function stripToTopicNames(node: KnowledgePointNode): KnowledgePointNode {
  return {
    name: node.name,
    mastery: node.mastery,
    overridden: node.overridden,
    source: node.source,
    note: null,
    last_assessed_at: null,
    evidence: [],
    override: null,
    children: node.children.map(stripToTopicNames),
  };
}

/** depth3：聚焦 topic 子树完整展开（含 evidence）；topic 未命中 → 回退 depth2 形状 */
function projectTopic(subject: SubjectRecord, topic: string): SubjectRecord {
  const topicNode = findTreeByName(subject.knowledge_tree, topic);
  return {
    name: subject.name,
    stats: subject.stats,
    mastery_summary: subject.mastery_summary,
    knowledge_tree: topicNode ? [structuredClone(topicNode)] : subject.knowledge_tree.map(stripToTopicNames),
  };
}

function findTreeByName(nodes: KnowledgePointNode[], name: string): KnowledgePointNode | null {
  for (const node of nodes) {
    if (node.name === name) return node;
    const hit = findTreeByName(node.children, name);
    if (hit) return hit;
  }
  return null;
}