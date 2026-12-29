import fse from "fs-extra";
import path from "node:path";
import { LearningPlanSchema, LearningPlansFileSchema } from "@knowledge-world/shared";
import type {
  LearningPlan,
  LearningPlanStatus,
  LearningPlansFile,
  PlanOverview,
  PlanPrerequisite,
  LearningConceptEntry,
  PlanApplication,
  PlanExtension,
  AdvanceAction,
  PlanNext,
  LearningPlanSummary,
} from "@knowledge-world/shared";
import { MapService } from "./map-service.js";
import { logWarn } from "./logger.js";
import { resolvePlanPrerequisites } from "./plan-prereq-resolver.js";
import { atomicRename } from "./concurrency/atomic-rename.js";
import { readTextFileWithTransientRetry } from "./concurrency/transient-read.js";
import { PlanPrebuildSchema, sanitizeId, ID_SUFFIX_LIMIT } from "@knowledge-world/shared";
import type { PlanPrebuild } from "@knowledge-world/shared";

/**
 * LearningPlanService —— 主题学习计划（ToDoList）数据层（02 §7 / 03 §1.4-1.7 / 09 §6.4/§8）。
 *
 * 归属模型（v2.1）：按主题归属、不绑定 session；单文件 learning-plan.json 顶层 plans[] 多 plan 并存；
 * 同 goal 进行中（probing/planning/active/paused）复用同一 plan，completed/abandoned 后新建。
 * 推进语义：固定阶段序 next = overview → prerequisites → concepts（拓扑序）→ applications → extensions；
 * 防环（成环/悬空 depends_on 边剔除降级，不报错）；per-user runExclusive 写盘串行；
 * 损坏文件备份为 .corrupt-{ts} 后空档起步（不静默覆盖用户进度）。
 *
 * AdvanceAction / PlanNext / LearningPlanSummary 类型定义在 @knowledge-world/shared
 * （增量 6 起路由与前端共用），此处 re-export 保持既有公开面不变。
 */

export type { AdvanceAction, PlanNext, LearningPlanSummary };

const GOAL_PREFIX_RE = /^(学习|学会|了解|理解|掌握|弄懂|搞懂)\s*/;

const IN_PROGRESS: readonly LearningPlanStatus[] = ["probing", "planning", "active", "paused"];

/**
 * 进程内 per-key 串行队列（chained-promise 模式；tail 恒 resolve，前一段失败不阻塞后一段；
 * 队尾归位时自我清理，防 Map 无限增长）。
 */
function chainByKey<T>(queue: Map<string, Promise<unknown>>, key: string, fn: () => Promise<T>): Promise<T> {
  const prev = queue.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  queue.set(key, tail);
  void tail.finally(() => {
    if (queue.get(key) === tail) queue.delete(key);
  });
  return next;
}

/**
 * 损坏备份 move 的进程内串行队列（key = path.resolve(plansPath)，跨 service 实例共享）。
 *
 * 为什么必须串行：并发读同时撞上损坏文件时，两个读者都会走备份 move；若落在同一毫秒
 * （stamp 相同 → dest 同名），Windows 上两次 MoveFileExW(REPLACE_EXISTING) 对同一
 * src→dest 并发会双双“成功”却把文件弄没（实测并发损坏读 20% 复现：源与备份一起消失，
 * “恰一份备份”断言失败）。串行后只允许第一个读者搬，后续在临界区内 re-check
 * pathExists 发现源已移走 → 跳过（仍恰一份备份）。
 * 不可复用实例 writeQueue：createPlan 等在 runExclusive 内调 readPlansSafe，会自锁死。
 */
const corruptBackupQueues = new Map<string, Promise<unknown>>();

/** 去重谓词能看的最小形状——真实 `LearningPlan` 与列表摘要 `LearningPlanSummary` 都满足。 */
export interface GoalDedupCandidate {
  readonly id: string;
  readonly goal: string;
  readonly goal_concept: string;
  readonly status: LearningPlanStatus;
}

/**
 * 找出与 (goal, goalConcept) 同主题且**进行中**的计划。
 *
 * 这是 `createPlan` 复用语义与包导入去重语义的**唯一**实现（抽成导出纯函数，
 * 供学习计划服务与分享服务共用，避免两份逻辑各自漂移——设计 §3.4）。
 * 四种配对（goal↔goal、concept↔concept、goal↔concept、concept↔goal）任一命中即算同主题；
 * 归一后为空串的一侧不参与比较（"只含前缀/标点"的 goal 不得误判同主题）。
 */
export function findInProgressGoalMatch<T extends GoalDedupCandidate>(
  plans: readonly T[],
  goal: string,
  goalConcept: string,
): T | undefined {
  const normGoal = normalizeGoalForDedup(goal);
  const normConcept = normalizeGoalForDedup(goalConcept || goal);
  const isSameNonEmpty = (a: string, b: string): boolean => a !== "" && a === b;
  return plans.find((p) => {
    if (!IN_PROGRESS.includes(p.status)) return false;
    const pg = normalizeGoalForDedup(p.goal);
    const pc = normalizeGoalForDedup(p.goal_concept);
    return (
      isSameNonEmpty(pg, normGoal) ||
      isSameNonEmpty(pc, normConcept) ||
      isSameNonEmpty(pg, normConcept) ||
      isSameNonEmpty(pc, normGoal)
    );
  });
}

/** 归一用于去重：去前缀、去括号修饰语、去标点空白、转小写。L1 确定性去重 */
export function normalizeGoalForDedup(goal: string): string {
  let s = goal.trim().replace(GOAL_PREFIX_RE, "").trim();
  // 去括号修饰语（够用即可…）——中英文括号均处理
  s = s.replace(/[（(][^）)]*[）)]/g, "");
  // 去标点与空白（Unicode 标点 + 常见中文标点）
  s = s.replace(/[\s\p{P}]/gu, "");
  // 全角字母数字转半角（可选，\p{P} 已去标点，字母数字全角仍需转）
  s = s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  s = s.replace(/[Ａ-Ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  s = s.replace(/[ａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  return s.toLowerCase();
}

/** 导入冲突时给 goal 加的后缀（`（导入MM-DD）`），让用户一眼看出是导入产生的副本 */
export function importedGoalSuffix(nowIso: string): string {
  const d = new Date(nowIso);
  if (Number.isNaN(d.getTime())) return "（导入）";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `（导入${mm}-${dd}）`;
}

/**
 * 导入冲突时给计划编号派生一个新 id：`{原id}-import-MMDD`，仍不合法则退到 `plan-{8位随机小写}`。
 * 计划编号不参与 node id 约束，但沿用 `sanitizeId` 保证字符集稳定（不含中文/空格/大写）。
 */
export function buildImportedPlanId(originalId: string, nowIso: string): string {
  const d = new Date(nowIso);
  const valid = !Number.isNaN(d.getTime());
  const mm = valid ? String(d.getMonth() + 1).padStart(2, "0") : "00";
  const dd = valid ? String(d.getDate()).padStart(2, "0") : "00";
  const derived = sanitizeId(`${originalId}-import-${mm}${dd}`);
  if (derived.length > 0) return derived;
  return `plan-${randomSuffix(8)}`;
}

/** 8 位小写字母数字（不含易混字符），保证任何语言的原 id 都能派生出可读编号 */
function randomSuffix(len: number): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  let out = "";
  for (let i = 0; i < len; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

/** 状态机：start/pause/resume/abandon 的合法转移（completed 仅由推进规则自动触发） */
const TRANSITIONS: Record<LearningPlanStatus, Partial<Record<"start" | "pause" | "resume" | "abandon", LearningPlanStatus>>> = {
  probing: { start: "active", abandon: "abandoned" },
  planning: { start: "active", abandon: "abandoned" },
  active: { pause: "paused", abandon: "abandoned" },
  paused: { resume: "active", abandon: "abandoned" },
  completed: {},
  abandoned: {},
};

export interface CreatePlanOptions {
  goal: string;
  goal_concept: string;
  overview: PlanOverview;
  prerequisites: PlanPrerequisite[];
  concepts: LearningConceptEntry[];
  applications: PlanApplication[];
  /** 向外连接（B 方案，可选；复用合并时同 id 沿用旧 status，与 applications 同语义） */
  extensions?: PlanExtension[];
  /** 初始状态，默认 probing（09 §6.4：G1 suitable 后即建 plan，问卷挂 prerequisites） */
  status?: LearningPlanStatus;
  /** 默认 true：同 goal 进行中复用同一 plan（避免进度分裂）；false 强制新建 */
  reuse?: boolean;
  /**
   * 默认 true：建计划时用内置依赖图解析/补全 prerequisites（隐式前置探测的确定性落点）。
   * **false = 完全按传入的 prerequisites 落盘**，不做图查询。
   *
   * 什么时候传 false：单测/导入/回放等"要精确构造固定前置"的场景——
   * 图会往里补它登记的前置（并集语义），那不是这些场景想验的东西。
   */
  resolvePrerequisitesFromGraph?: boolean;
}

export interface LearningPlanServiceOptions {
  nowFn?: () => string;
  idGen?: () => string;
}

export class LearningPlanService {
  private readonly mapService: MapService;
  private readonly nowFn: () => string;
  private readonly idGen: () => string;
  /** per-user 写盘串行（同 profile-service runExclusive 模式） */
  private readonly writeQueue = new Map<string, Promise<unknown>>();

  constructor(mapService: MapService, opts: LearningPlanServiceOptions = {}) {
    this.mapService = mapService;
    this.nowFn = opts.nowFn ?? (() => new Date().toISOString());
    this.idGen = opts.idGen ?? (() => `plan-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  }

  // --------------------------------------------------------------------------
  // 内部路径 / IO
  // --------------------------------------------------------------------------

  private plansPath(userId: string): string {
    return path.join(this.mapService.dataDir, userId, "learning-plan.json");
  }

  /**
   * 读 plans 文件；损坏 → 备份 .corrupt-{ts} 后空档起步（不 throw）。
   *
   * 读侧瞬时重试：writer 的 atomicWrite 走 atomicRename 替换窗口，并发读者会偶发
   * ENOENT/EPERM/EBUSY/EACCES。旧实现 `pathExists=true` 后 `readJson` 撞窗抛 ENOENT 会被
   * 误当"损坏"→ 把合法文件搬走 .corrupt-*（unified-batch ⑤ 实测 2% 复现：plan 消失，
   * pollPlanPrebuild 10s 超时）。故真实读取统一走 concurrency/transient-read.ts。
   * 文件确实不存在（从未有过/已删除）仍走 pathExists 快路径立即空档起步，不等预算。
   */
  private async readPlansSafe(userId: string): Promise<LearningPlansFile> {
    const target = this.plansPath(userId);
    if (!(await fse.pathExists(target))) return LearningPlansFileSchema.parse({ plans: [] });
    let text: string;
    try {
      text = await readTextFileWithTransientRetry(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // 检查后消失（并发 move/测试清理）：按缺失处理，绝不把不存在的文件当"损坏"去备份
        return LearningPlansFileSchema.parse({ plans: [] });
      }
      return this.backupCorruptAndStartFresh(userId, target, err);
    }
    try {
      // BOM 兼容：原 fse.readJson 经 jsonfile.stripBom 会剥 BOM，直接 JSON.parse 不会 → 保持一致
      return LearningPlansFileSchema.parse(JSON.parse(text.replace(/^\uFEFF/, "")));
    } catch (err) {
      return this.backupCorruptAndStartFresh(userId, target, err);
    }
  }

  /** 损坏文件备份 .corrupt-{ts} 后空档起步（读错误/解析失败共用）。 */
  private async backupCorruptAndStartFresh(
    userId: string,
    target: string,
    err: unknown,
  ): Promise<LearningPlansFile> {
    logWarn("learning-plan-service: learning-plan.json unreadable — backing up and starting fresh", {
      userId,
      err: err instanceof Error ? err.message : String(err),
    });
    try {
      if (await fse.pathExists(target)) {
        await chainByKey(corruptBackupQueues, path.resolve(target), async () => {
          // 临界区内 re-check：前一个并发读者可能已把损坏文件搬走 → 跳过（不重复搬）
          if (!(await fse.pathExists(target))) return;
          // 备份名可能被占用（杀毒扫描锁句柄等）→ 递增后缀重试；
          // 尽力保住原始损坏内容，否则随后 atomicWrite 的 rename 会把它彻底覆盖（静默丢用户进度）
          const stamp = Date.now();
          let moved = false;
          for (let n = 0; n < 5 && !moved; n++) {
            const dest = n === 0 ? `${target}.corrupt-${stamp}` : `${target}.corrupt-${stamp}-${n + 1}`;
            try {
              await fse.move(target, dest, { overwrite: false });
              moved = true;
            } catch {
              // 换下一个后缀继续尝试
            }
          }
          if (!moved) throw new Error("learning-plan-service: all corrupt backup destinations failed");
        });
      }
    } catch (backupErr) {
      logWarn("learning-plan-service: corrupt backup rename failed", {
        userId,
        err: backupErr instanceof Error ? backupErr.message : String(backupErr),
      });
    }
    return LearningPlansFileSchema.parse({ plans: [] });
  }

  /** 原子写：tmp → rename；Windows EPERM/EBUSY/EACCES 限时重试
   *  （与 task-batch/profile 共用 concurrency/atomic-rename.ts，裸 rename 无消失窗口） */
  private async atomicWrite(userId: string, file: LearningPlansFile): Promise<void> {
    const parsed = LearningPlansFileSchema.parse(file);
    const target = this.plansPath(userId);
    const tmp = `${target}.tmp`;
    await fse.ensureDir(path.dirname(target));
    await fse.writeJson(tmp, parsed, { spaces: 2 });
    await atomicRename(tmp, target);
  }

  private runExclusive<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    return chainByKey(this.writeQueue, userId, fn);
  }

  // --------------------------------------------------------------------------
  // 公开接口
  // --------------------------------------------------------------------------

  async createPlan(userId: string, opts: CreatePlanOptions): Promise<LearningPlan> {
    const goal = opts.goal.trim();
    if (!goal) throw new Error("learning-plan-service: createPlan requires a non-empty goal");
    // 终态只能经状态机到达（abandon 转移 / maybeAutoComplete 自动触发），不允许凭空建出死 plan
    if (opts.status === "completed" || opts.status === "abandoned") {
      throw new Error(`learning-plan-service: createPlan rejects terminal initial status: ${opts.status}`);
    }
    const now = this.nowFn();
    // 隐式前置探测的**确定性落点**（用户 2026-10-03 决策 4）：
    // 无论 LLM 是否查过内置依赖图，建计划时都用图解析一次目标概念的前置——
    // 图里有 → 图的前置在前 + LLM 的额外发现补后（并集）；图里没有 → 保留 LLM 自推。
    const effectivePrerequisites =
      opts.resolvePrerequisitesFromGraph === false
        ? opts.prerequisites
        : (
            await resolvePlanPrerequisites(opts.goal_concept.trim() || goal, opts.prerequisites)
          ).prerequisites;
    return this.runExclusive(userId, async () => {
      const file = await this.readPlansSafe(userId);
      const existing = (opts.reuse ?? true)
        ? findInProgressGoalMatch(file.plans, goal, opts.goal_concept || goal)
        : undefined;
      const plan = LearningPlanSchema.parse({
        _version: 1,
        id: existing?.id ?? this.idGen(),
        goal,
        goal_concept: opts.goal_concept.trim() || goal,
        // 复用时保留原状态（probing 问卷挂起中/active 学到一半），新建用 opts.status（默认 probing）
        status: existing?.status ?? opts.status ?? "probing",
        created_at: existing?.created_at ?? now,
        updated_at: now,
        overview: opts.overview,
        // 复用合并：同 id 条目沿用旧进度（问卷已发待答/任务已做），新分解结果只是补充/重排——
        // 否则同 goal 重建会把学到一半的进度清零，违背"避免进度分裂"的复用初衷
        prerequisites: mergeStatusById(effectivePrerequisites, existing?.prerequisites),
        concepts: mergeConceptProgress(sanitizeConcepts(opts.concepts), existing?.concepts),
        applications: mergeStatusById(opts.applications, existing?.applications),
        extensions: cleanExtensionRefs(
          mergeStatusById(opts.extensions ?? [], existing?.extensions),
          mergeConceptProgress(sanitizeConcepts(opts.concepts), existing?.concepts),
        ),
      });
      if (existing) {
        file.plans = file.plans.map((p) => (p.id === existing.id ? plan : p));
      } else {
        file.plans.push(plan);
      }
      await this.atomicWrite(userId, file);
      return plan;
    });
  }

  async getPlan(userId: string, planId: string): Promise<LearningPlan | null> {
    const file = await this.readPlansSafe(userId);
    return file.plans.find((p) => p.id === planId) ?? null;
  }

  /**
   * 读全部计划（不做状态过滤）。导入预览要按去重谓词预判"会不会改名"，
   * 需要看到**所有**计划而不只是进行中的——所以不能复用 `listPlans` 的缺省过滤。
   */
  async readAllPlans(userId: string): Promise<LearningPlan[]> {
    const file = await this.readPlansSafe(userId);
    return file.plans;
  }

  /**
   * 导入一份计划（设计 §3.6）。与 `createPlan` 的关键差别：
   * - **不合并进度**：导入必须独立成新计划，绝不覆盖同名计划的既有进度；
   * - **不拒绝终态**：`completed`/`abandoned` 原样保留（导入特例，C08）——
   *   `createPlan` 的"禁止终态初始"校验在这里不适用；
   * - 冲突改名：命中进行中同主题，或 id 相撞 → 新编号 + goal 后缀 `（导入MM-DD）`。
   *
   * 去环/去悬空走 `sanitizeConcepts` + `cleanExtensionRefs` 三件套（脏包不得写坏推进器）。
   * `created_at` 保留原值（计划自身的历史不该被改写）；`updated_at` 置导入时刻
   * （它刚进入本用户的 plans[]，面板按 updated_at 排序要能看到它）。
   */
  async importPlan(
    userId: string,
    plan: LearningPlan,
  ): Promise<{ id: string; action: "inserted" | "renamed-new"; goal: string }> {
    return this.runExclusive(userId, async () => {
      const file = await this.readPlansSafe(userId);
      const now = this.nowFn();

      const goalConflict = findInProgressGoalMatch(file.plans, plan.goal, plan.goal_concept);
      const idConflict = file.plans.some((p) => p.id === plan.id);
      const renamed = goalConflict !== undefined || idConflict;

      // 派生编号本身也可能已被占用（同一天第三次导入同一包：`{id}-import-MMDD` 与第二次撞车），
      // 逐后缀推进到空闲编号——否则会往 plans[] 塞两个同 id 计划，后续 find/update 只认第一个。
      const usedPlanIds = new Set(file.plans.map((p) => p.id));
      let finalId = renamed ? buildImportedPlanId(plan.id, now) : plan.id;
      if (usedPlanIds.has(finalId)) {
        let suffix = 2;
        while (usedPlanIds.has(`${finalId}-n${suffix}`)) {
          suffix++;
          if (suffix > ID_SUFFIX_LIMIT) {
            throw new Error(
              `导入失败：计划编号 ${finalId} 的 -n2…-n${ID_SUFFIX_LIMIT} 已被占满，请稍后重试`,
            );
          }
        }
        finalId = `${finalId}-n${suffix}`;
      }
      const finalGoal = renamed ? `${plan.goal}${importedGoalSuffix(now)}` : plan.goal;

      const concepts = sanitizeConcepts(plan.concepts);
      const stored = LearningPlanSchema.parse({
        ...plan,
        id: finalId,
        goal: finalGoal,
        updated_at: now,
        concepts,
        extensions: cleanExtensionRefs(plan.extensions, concepts),
      });

      file.plans.push(stored);
      await this.atomicWrite(userId, file);
      return { id: finalId, action: renamed ? "renamed-new" : "inserted", goal: finalGoal };
    });
  }

  /**
   * 列 plan 摘要（不展开完整任务树，省 token——03 §1.7）。
   * status 缺省 = 进行中（probing/planning/active/paused）；空数组 = 不过滤（全部）。
   */
  async listPlans(
    userId: string,
    opts?: { status?: LearningPlanStatus[] },
  ): Promise<LearningPlanSummary[]> {
    const file = await this.readPlansSafe(userId);
    const wanted = opts?.status === undefined ? [...IN_PROGRESS] : opts.status;
    return file.plans
      .filter((p) => wanted.length === 0 || wanted.includes(p.status))
      .map(toSummary);
  }

  async updatePlan(
    userId: string,
    planId: string,
    patch: Partial<Pick<LearningPlan, "overview" | "prerequisites" | "concepts" | "applications" | "extensions" | "status">>,
  ): Promise<LearningPlan> {
    return this.runExclusive(userId, async () => {
      const file = await this.readPlansSafe(userId);
      const idx = file.plans.findIndex((p) => p.id === planId);
      if (idx === -1) throw new Error(`learning-plan-service: plan not found: ${planId}`);
      // status 补丁不得绕过状态机：只允许与 TRANSITIONS 可达一致的转移（completed 无入边 → 永远拒绝）；
      // 同值赋值（no-op）放行。要转移请优先走 advancePlan（有明确的 action 语义与审计日志）。
      if (patch.status !== undefined && patch.status !== file.plans[idx].status) {
        const reachable = Object.values(TRANSITIONS[file.plans[idx].status]).includes(patch.status);
        if (!reachable) {
          throw new Error(
            `learning-plan-service: illegal status patch ${file.plans[idx].status} -> ${patch.status} (use advancePlan)`,
          );
        }
      }
      const merged: LearningPlan = {
        ...file.plans[idx],
        ...patch,
        ...(patch.concepts ? { concepts: sanitizeConcepts(patch.concepts) } : {}),
        updated_at: this.nowFn(),
      };
      // extensions.relates_to 非破坏性清理（无门控、每次 update 都跑）：concepts 增删后悬空的
      // 内部引用只过滤该项，条保留（与 planner 归一化同语义；整体覆盖语义不变）。幂等无害。
      {
        const ids = new Set(merged.concepts.map((c) => c.id));
        for (const ext of merged.extensions) {
          ext.relates_to = ext.relates_to.filter((r) => ids.has(r));
        }
      }
      file.plans[idx] = LearningPlanSchema.parse(merged);
      await this.atomicWrite(userId, file);
      return file.plans[idx];
    });
  }

  /**
   * 写入预构建批次记录（用户确认计划后起批量建页时调用；幂等覆盖）。
   * 非法 scope/status 由 schema 校验拒绝；计划不存在抛错。
   */
  async setPrebuild(userId: string, planId: string, prebuild: PlanPrebuild): Promise<LearningPlan> {
    const parsed = PlanPrebuildSchema.parse(prebuild);
    return this.runExclusive(userId, async () => {
      const file = await this.readPlansSafe(userId);
      const idx = file.plans.findIndex((p) => p.id === planId);
      if (idx === -1) throw new Error(`learning-plan-service: plan not found: ${planId}`);
      const merged: LearningPlan = {
        ...file.plans[idx],
        prebuild: parsed,
        updated_at: this.nowFn(),
      };
      file.plans[idx] = LearningPlanSchema.parse(merged);
      await this.atomicWrite(userId, file);
      return file.plans[idx];
    });
  }

  async advancePlan(
    userId: string,
    planId: string,
    action: AdvanceAction,
  ): Promise<{ plan: LearningPlan; next: PlanNext | null }> {
    return this.runExclusive(userId, async () => {
      const file = await this.readPlansSafe(userId);
      const idx = file.plans.findIndex((p) => p.id === planId);
      if (idx === -1) throw new Error(`learning-plan-service: plan not found: ${planId}`);
      const plan = structuredClone(file.plans[idx]);

      // 终态锁定：completed/abandoned 的 plan 不再接受推进类 action（状态转移类仍走下方状态机，终态转移表为空 → 同样拒绝）
      const isTransitionAction =
        action.type === "start" || action.type === "pause" || action.type === "resume" || action.type === "abandon";
      if ((plan.status === "completed" || plan.status === "abandoned") && !isTransitionAction) {
        throw new Error(`learning-plan-service: plan ${planId} is ${plan.status}; progress actions are locked`);
      }

      switch (action.type) {
        case "start":
        case "pause":
        case "resume":
        case "abandon": {
          const target = TRANSITIONS[plan.status][action.type];
          if (!target) {
            throw new Error(`learning-plan-service: illegal transition ${plan.status} --${action.type}-->`);
          }
          plan.status = target;
          break;
        }
        case "set_prerequisite_status": {
          const pre = plan.prerequisites.find((p) => p.id === action.prerequisite_id);
          if (!pre) throw new Error(`learning-plan-service: prerequisite not found: ${action.prerequisite_id}`);
          pre.status = action.status;
          markOverviewDoneOnProgress(plan);
          break;
        }
        case "task_done": {
          const c = plan.concepts.find((x) => x.id === action.concept_id);
          if (!c) throw new Error(`learning-plan-service: concept not found: ${action.concept_id}`);
          if (c.status === "skipped") throw new Error(`learning-plan-service: concept ${c.id} is skipped`);
          // 无任务概念（LLM 生成"自明概念"时可能 tasks 为空）：computeNext 会指向它，但没有任务可完成——
          // 直接视为已讲完置 done，避免 next 永远卡在该概念上的死锁（逃逸通道原只有 skip_concept）
          if (c.tasks.length === 0) {
            c.status = "done";
            markOverviewDoneOnProgress(plan);
            break;
          }
          const task = c.tasks.find((t) => t.status === "pending" || t.status === "active");
          if (!task) throw new Error(`learning-plan-service: no pending task on concept ${c.id}`);
          task.status = "done";
          if (c.tasks.every((t) => t.status === "done" || t.status === "skipped")) c.status = "done";
          markOverviewDoneOnProgress(plan);
          break;
        }
        case "skip_concept": {
          const c = plan.concepts.find((x) => x.id === action.concept_id);
          if (!c) throw new Error(`learning-plan-service: concept not found: ${action.concept_id}`);
          c.status = "skipped";
          markOverviewDoneOnProgress(plan);
          break;
        }
        case "set_application_status": {
          const app = plan.applications.find((a) => a.id === action.application_id);
          if (!app) throw new Error(`learning-plan-service: application not found: ${action.application_id}`);
          app.status = action.status;
          markOverviewDoneOnProgress(plan);
          break;
        }
        case "set_extension_status": {
          const ext = plan.extensions.find((e) => e.id === action.extension_id);
          if (!ext) throw new Error(`learning-plan-service: extension not found: ${action.extension_id}`);
          ext.status = action.status;
          markOverviewDoneOnProgress(plan);
          break;
        }
        case "prebuild": {
          // prebuild 不进状态机：起批量建页走预构建通道（工具层 advance_learning_plan 截流）。
          // 此处显式拒绝——switch 无 default，漏掉会静默 no-op 后报"推进成功"（工具层 ADVANCE_ACTIONS 注释的前车之鉴）。
          throw new Error(`learning-plan-service: prebuild is not a plan transition, use the prebuild channel (scope=${action.scope})`);
        }
      }

      maybeAutoComplete(plan);
      plan.updated_at = this.nowFn();
      file.plans[idx] = LearningPlanSchema.parse(plan);
      await this.atomicWrite(userId, file);
      return { plan: file.plans[idx], next: computeNext(file.plans[idx]) };
    });
  }

  /**
   * 读时语义解析：把计划条目关联到知识地图节点（不落盘、不抛错）。
   *
   * 链接 = “条目与节点讲的是同一个知识”的语义同一关系，而非字符串碰巧相似，
   * 更不依赖 Agent 手动回填：已存有效 node_id（节点仍在）直接保留；缺失或
   * 失效的按名判定——归一化（去空白/标点/结构助词“的”，拉丁小写）后相等且
   * 全图唯一 → 链上；否则空着（宁缺毋滥：子话题如“三角形的分类”不得链到
   * 父概览“三角形”上，没有专属页面就没有链接）。候选还必须有点可开的页
   *（自带或任一后代带页），否则按钮点了没反应——不如不出。map 不可读时原样返回。
   */
  async resolvePlanLinks(userId: string, plan: LearningPlan): Promise<LearningPlan> {
    const clone: LearningPlan = structuredClone(plan);
    let snapshot: PlanLinkSnapshot;
    try {
      const fullMap = await this.mapService.readFullMap(userId);
      snapshot = buildPlanLinkSnapshot(fullMap.nodes);
    } catch {
      return clone;
    }
    const resolveOne = (name: string, current: string | undefined): string | undefined => {
      const key = normalizeLinkText(name);
      if (!key) return undefined;
      // 存量直链：节点仍在且有点可开的页才保留，否则按名重解析
      if (current !== undefined && snapshot.ids.has(current) && isPlanLinkOpenable(snapshot, current)) {
        return current;
      }
      // 同一知识判定：归一化后相等且全图唯一。子话题（含父名但不等，如
      // “三角形的分类” vs “三角形”）不是同一知识，不链——等专属页面建好再链。
      // 且候选必须有点可开的页（概念节点无页、后代也无页 → 不出死按钮）。
      const exact = snapshot.labels.filter((l) => l.norm === key);
      if (exact.length === 1 && isPlanLinkOpenable(snapshot, exact[0].id)) return exact[0].id;
      return undefined;
    };
    for (const c of clone.concepts) {
      c.node_id = resolveOne(c.concept, c.node_id);
      for (const t of c.tasks) t.node_id = resolveOne(t.target_concept, t.node_id);
    }
    for (const pre of clone.prerequisites) pre.node_id = resolveOne(pre.concept, pre.node_id);
    for (const app of clone.applications) app.node_id = resolveOne(app.title, app.node_id);
    for (const ext of clone.extensions) ext.node_id = resolveOne(ext.title, ext.node_id);
    return LearningPlanSchema.parse(clone);
  }

  /**
   * 改名/合并联动：把所有 plans 中指向旧节点 id 的直链重写为新 id
   * （concepts[].node_id / concepts[].tasks[].node_id / prerequisites[].node_id /
   * applications[].node_id / extensions[].node_id）。
   *
   * 语义：1:1 精确重映射（rename-id）与 N:1 收敛（merge/combine 的源 ids → 合并节点）
   * 都走这里——内容还在（换了个 id 继续承载），链接就跟过去，不断链。
   * 与 detachNodesFromPlans 的区别：删是内容没了，只能清；改是内容还在，必须跟。
   * 空映射 / 无 plan / 文件缺失损坏 → 返回 0 不抛错。`updated_at` 仅在实际改写时推进。
   */
  async remapNodeIds(
    userId: string,
    idMap: Readonly<Record<string, string>>,
  ): Promise<{ remappedCount: number; affectedPlans: string[] }> {
    const entries = Object.entries(idMap).filter(([oldId, newId]) => oldId !== newId);
    if (entries.length === 0) return { remappedCount: 0, affectedPlans: [] };
    const remap = new Map(entries);
    return this.runExclusive(userId, async () => {
      const file = await this.readPlansSafe(userId);
      if (file.plans.length === 0) return { remappedCount: 0, affectedPlans: [] };
      let remappedCount = 0;
      const affectedPlans: string[] = [];
      const rewrite = (current: string | undefined): string | undefined => {
        if (current === undefined) return undefined;
        const next = remap.get(current);
        if (next === undefined) return current;
        remappedCount++;
        return next;
      };
      for (const plan of file.plans) {
        const before = remappedCount;
        for (const c of plan.concepts) {
          c.node_id = rewrite(c.node_id);
          for (const t of c.tasks) t.node_id = rewrite(t.node_id);
        }
        for (const pre of plan.prerequisites) pre.node_id = rewrite(pre.node_id);
        for (const app of plan.applications) app.node_id = rewrite(app.node_id);
        for (const ext of plan.extensions) ext.node_id = rewrite(ext.node_id);
        if (remappedCount > before) {
          plan.updated_at = this.nowFn();
          affectedPlans.push(plan.id);
        }
      }
      if (remappedCount > 0) {
        await this.atomicWrite(userId, file);
      }
      return { remappedCount, affectedPlans };
    });
  }

  /**
   * 删除节点联动：清除所有 plans 中指向已删节点的直链（concepts[].node_id /
   * concepts[].tasks[].node_id / prerequisites[].node_id / applications[].node_id / extensions[].node_id）。
   *
   * 语义：删即清（置为 undefined），恢复不回填，避免僵尸引用。空集 / 无 plan /
   * 文件缺失损坏 → 返回 0 不抛错。`updated_at` 仅在实际清掉引用时推进。
   */
  async detachNodesFromPlans(
    userId: string,
    nodeIds: string[],
  ): Promise<{ clearedCount: number; affectedPlans: string[] }> {
    if (nodeIds.length === 0) return { clearedCount: 0, affectedPlans: [] };
    const deleted = new Set(nodeIds);
    return this.runExclusive(userId, async () => {
      const file = await this.readPlansSafe(userId);
      if (file.plans.length === 0) return { clearedCount: 0, affectedPlans: [] };
      let clearedCount = 0;
      const affectedPlans: string[] = [];
      for (const plan of file.plans) {
        let touched = false;
        for (const c of plan.concepts) {
          if (c.node_id !== undefined && deleted.has(c.node_id)) {
            c.node_id = undefined;
            clearedCount++;
            touched = true;
          }
          for (const t of c.tasks) {
            if (t.node_id !== undefined && deleted.has(t.node_id)) {
              t.node_id = undefined;
              clearedCount++;
              touched = true;
            }
          }
        }
        for (const pre of plan.prerequisites) {
          if (pre.node_id !== undefined && deleted.has(pre.node_id)) {
            pre.node_id = undefined;
            clearedCount++;
            touched = true;
          }
        }
        for (const app of plan.applications) {
          if (app.node_id !== undefined && deleted.has(app.node_id)) {
            app.node_id = undefined;
            clearedCount++;
            touched = true;
          }
        }
        for (const ext of plan.extensions) {
          if (ext.node_id !== undefined && deleted.has(ext.node_id)) {
            ext.node_id = undefined;
            clearedCount++;
            touched = true;
          }
        }
        if (touched) {
          plan.updated_at = this.nowFn();
          affectedPlans.push(plan.id);
        }
      }
      if (clearedCount > 0) {
        await this.atomicWrite(userId, file);
      }
      return { clearedCount, affectedPlans };
    });
  }
}

// ----------------------------------------------------------------------------
// 模块级纯逻辑
// ----------------------------------------------------------------------------

/**
 * 链接名归一化：去首尾空白，删空白、标点（含中英文标点）与结构助词“的”，拉丁小写。
 * “的”不改变所指（“三角形的三边关系”≡“三角形三边关系”）；其他字一律保留，
 * 子话题与父概览归一化后仍不等，天然区分。
 */
export function normalizeLinkText(s: string): string {
  return s.trim().replace(/[\s\p{P}]/gu, "").replace(/的/g, "").toLowerCase();
}

/** 计划链接快照：读时解析（resolvePlanLinks）与 P1 探针共用的只读视图。 */
export interface PlanLinkSnapshot {
  readonly ids: ReadonlySet<string>;
  readonly labels: ReadonlyArray<{ id: string; norm: string }>;
  readonly childrenOf: ReadonlyMap<string, readonly string[]>;
  readonly hasHtml: ReadonlySet<string>;
}

/** 快照输入的最小形状——readFullMap 的 nodes 原样满足。 */
export interface PlanLinkMapNode {
  readonly label?: string | null;
  readonly children?: readonly string[] | undefined;
  readonly has_html?: boolean | undefined;
}

/** 从整图构建快照（纯函数：root 条目不参与按名匹配）。 */
export function buildPlanLinkSnapshot(
  nodes: Readonly<Record<string, PlanLinkMapNode>>,
): PlanLinkSnapshot {
  const ids = new Set(Object.keys(nodes));
  const labels: Array<{ id: string; norm: string }> = [];
  const childrenOf = new Map<string, readonly string[]>();
  const hasHtml = new Set<string>();
  for (const [id, n] of Object.entries(nodes)) {
    if (id === "root") continue;
    const label = (n.label ?? "").trim();
    if (label) labels.push({ id, norm: normalizeLinkText(label) });
    childrenOf.set(id, [...(n.children ?? [])]);
    if (n.has_html) hasHtml.add(id);
  }
  return { ids, labels, childrenOf, hasHtml };
}

/**
 * 节点可开页性：自带页，或任一后代带页（概念节点本身常无页，页在 -intro 子节点上）。
 * BFS 下探，防环；图小，直接算不缓存。
 */
export function isPlanLinkOpenable(snapshot: PlanLinkSnapshot, id: string): boolean {
  const visited = new Set<string>([id]);
  const queue = [id];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (snapshot.hasHtml.has(cur)) return true;
    for (const child of snapshot.childrenOf.get(cur) ?? []) {
      if (!visited.has(child)) {
        visited.add(child);
        queue.push(child);
      }
    }
  }
  return false;
}

/**
 * 防环归一化（09 §2 防 P0 红线"成环引用降级为探测，不报错"）：
 * 悬空引用、自引用、与已接受边成环的引用——逐边剔除（logWarn），其余保留。
 */
function sanitizeConcepts(concepts: LearningConceptEntry[]): LearningConceptEntry[] {
  const ids = new Set(concepts.map((c) => c.id));
  const accepted = new Map<string, Set<string>>();
  const reaches = (from: string, target: string): boolean => {
    if (from === target) return true;
    const seen = new Set<string>([from]);
    const stack = [from];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const dep of accepted.get(cur) ?? []) {
        if (dep === target) return true;
        if (!seen.has(dep)) {
          seen.add(dep);
          stack.push(dep);
        }
      }
    }
    return false;
  };
  for (const c of concepts) {
    const deps = new Set<string>();
    // depends_on 兜底：LLM 骨架常漏该字段（zod parse 之前运行，undefined 会 TypeError
    // "c.depends_on is not iterable"，线上 trace t_1787653807220 实锤），按防环契约降级为空
    const rawDeps = Array.isArray(c.depends_on) ? c.depends_on : [];
    if (!Array.isArray(c.depends_on)) {
      logWarn("learning-plan-service: concept missing/invalid depends_on, degrading to empty", {
        concept: c.id,
        received: typeof c.depends_on,
      });
    }
    for (const dep of rawDeps) {
      if (dep === c.id) {
        logWarn("learning-plan-service: dropping self dependency", { concept: c.id });
        continue;
      }
      if (!ids.has(dep)) {
        logWarn("learning-plan-service: dropping dangling dependency", { concept: c.id, dep });
        continue;
      }
      if (reaches(dep, c.id)) {
        logWarn("learning-plan-service: dropping cycle-forming dependency", { concept: c.id, dep });
        continue;
      }
      deps.add(dep);
    }
    accepted.set(c.id, deps);
  }
  return concepts.map((c) => ({ ...c, depends_on: [...(accepted.get(c.id) ?? [])] }));
}

/**
 * 向外连接引用清理（B 方案）：relates_to 只保留 concepts 中存在的 id，非破坏性
 * （条保留，只过滤悬空项）。tools 直调路径的 concepts 未经 planner 校验，
 * 在此统一收口；updatePlan 侧另有同语义清理。
 */
function cleanExtensionRefs<T extends { relates_to: string[] }>(
  extensions: T[],
  concepts: Array<{ id: string }>,
): T[] {
  const ids = new Set(concepts.map((c) => c.id));
  return extensions.map((e) => ({
    ...e,
    relates_to: Array.isArray(e.relates_to) ? e.relates_to.filter((r) => ids.has(r)) : [],
  }));
}

/** 复用合并（prerequisites/applications）：同 id 条目沿用旧 status，问卷"已发待答"/应用完成态不因重建丢失 */
function mergeStatusById<T extends { id: string; status: "pending" | "active" | "done" | "skipped" }>(
  fresh: T[],
  prev: T[] | undefined,
): T[] {
  if (!prev) return fresh;
  const prevStatus = new Map(prev.map((p) => [p.id, p.status] as const));
  return fresh.map((f) => {
    const s = prevStatus.get(f.id);
    return s === undefined ? f : { ...f, status: s };
  });
}

/**
 * 复用合并（concepts）：同 id 概念沿用旧概念 status 与任务 status（任务按 task_type+target_concept 对齐、
 * 逐个消耗不重复取用）；新分解新增的概念保持全新状态。id 不匹配（LLM 重新分解换了 id）则视为新内容。
 */
function mergeConceptProgress(
  fresh: LearningConceptEntry[],
  prev: LearningConceptEntry[] | undefined,
): LearningConceptEntry[] {
  if (!prev) return fresh;
  const byId = new Map(prev.map((p) => [p.id, p] as const));
  return fresh.map((c) => {
    const o = byId.get(c.id);
    if (!o) return c;
    const used = new Set<number>();
    // tasks 兜底：fresh 条目可能未过归一（updatePlan 等调用方直传），缺省按空任务合并
    const tasks = (Array.isArray(c.tasks) ? c.tasks : []).map((t) => {
      const oi = o.tasks.findIndex(
        (ot, i) => !used.has(i) && ot.task_type === t.task_type && ot.target_concept === t.target_concept,
      );
      if (oi === -1) return t;
      used.add(oi);
      return { ...t, status: o.tasks[oi].status };
    });
    return { ...c, status: o.status, tasks };
  });
}

/**
 * 开篇隐式完成：任何推进类 action 首次发生即视为用途概览页已读（教学顺序：概览在最前），
 * 否则 computeNext 会被 pending 的 overview 永久阻塞（无独立"读完概览"动作）。
 */
function markOverviewDoneOnProgress(plan: LearningPlan): void {
  if (plan.overview.purpose.trim() && plan.overview.status !== "done") plan.overview.status = "done";
}

/**
 * 概念全部 done/skipped 且 applications/extensions 全部 done/skipped → 自动 completed（09 §7 分支①终点）。
 * 空 concepts + 非空 applications 的 plan（02 §7.1「缺的阶段留空数组」合法形态）也算全部完成；
 * 但 concepts/applications/extensions 全空（too_broad 空骨架，09 §10.1）不误判 completed——必须至少有一项工作。
 * extensions 计入完成条件但可一键 skip；旧数据 extensions=[] 空真值，无感兼容。
 */
function maybeAutoComplete(plan: LearningPlan): void {
  if (plan.status !== "active") return;
  const hasWork = plan.concepts.length > 0 || plan.applications.length > 0 || plan.extensions.length > 0;
  const conceptsDone = plan.concepts.every((c) => c.status === "done" || c.status === "skipped");
  const appsDone = plan.applications.every((a) => a.status === "done" || a.status === "skipped");
  const extsDone = plan.extensions.every((e) => e.status === "done" || e.status === "skipped");
  if (hasWork && conceptsDone && appsDone && extsDone) plan.status = "completed";
}

function conceptCleared(plan: LearningPlan, conceptName: string): boolean {
  return plan.concepts.some(
    (c) => (c.concept === conceptName || c.id === conceptName) && (c.status === "done" || c.status === "skipped"),
  );
}

/** 固定阶段序 next：overview → prerequisites → concepts（拓扑序）→ applications → extensions → null */
export function computeNext(plan: LearningPlan): PlanNext | null {
  if (plan.overview.purpose.trim() && plan.overview.status !== "done") return { phase: "overview" };

  // 前置检查是 probing/planning 阶段专属：start（诊断结束）后不再阻塞——
  // 缺口前置由 concepts 学习序列承载（09 §6.4/§7 分支①），条目本身仅作诊断记录
  const pre =
    plan.status === "probing" || plan.status === "planning"
      ? plan.prerequisites.find(
          (p) => (p.status === "pending" || p.status === "active") && !conceptCleared(plan, p.concept),
        )
      : undefined;
  if (pre) return { phase: "prerequisite", ref: pre.id };

  // 概念：Kahn 拓扑序，取第一个「依赖全 done/skipped」的未完成概念
  const resolved = new Set(
    plan.concepts.filter((c) => c.status === "done" || c.status === "skipped").map((c) => c.id),
  );
  const pool = plan.concepts.filter((c) => c.status !== "done" && c.status !== "skipped");
  const order: LearningConceptEntry[] = [];
  let progress = true;
  while (progress && pool.length > 0) {
    progress = false;
    for (let i = 0; i < pool.length; i++) {
      if (pool[i].depends_on.every((d) => resolved.has(d))) {
        const next = pool.splice(i, 1)[0];
        resolved.add(next.id);
        order.push(next);
        progress = true;
        break;
      }
    }
  }
  // pool 剩余 = 依赖死锁（防环后不应发生，防御性兜底仍取第一个）
  const first = order[0] ?? pool[0];
  if (first) {
    const task = first.tasks.find((t) => t.status === "pending" || t.status === "active");
    return { phase: "concept", ref: first.id, task_type: task?.task_type };
  }

  const app = plan.applications.find((a) => a.status === "pending" || a.status === "active");
  if (app) return { phase: "application", ref: app.id };
  const ext = plan.extensions.find((e) => e.status === "pending" || e.status === "active");
  if (ext) return { phase: "extension", ref: ext.id };
  return null;
}

function toSummary(plan: LearningPlan): LearningPlanSummary {
  return {
    id: plan.id,
    goal: plan.goal,
    goal_concept: plan.goal_concept,
    status: plan.status,
    created_at: plan.created_at,
    updated_at: plan.updated_at,
    progress: {
      done_concepts: plan.concepts.filter((c) => c.status === "done" || c.status === "skipped").length,
      total_concepts: plan.concepts.length,
    },
    next: computeNext(plan),
  };
}
