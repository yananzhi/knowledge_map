import { sanitizeId, NODE_ID_RE, CURRENT_TASK_BATCH_VERSION } from "@knowledge-world/shared";
import { generateTraceId, appendTraceLog } from "../agents/trace.js";
import fse from "fs-extra";
import path from "node:path";
import type {
  LearningConceptEntry,
  LearningPlan,
  PlanPrebuildScope,
  SkillSnapshot,
  SubTaskSpec,
  TaskBatch,
  TaskNode,
} from "@knowledge-world/shared";
import type { LearningPlanService } from "./learning-plan-service.js";
import type { MapService } from "./map-service.js";
import type { TaskBatchService } from "./task-batch-service.js";
import { resolveDisciplineForConcept } from "./plan-discipline.js";
import { DIFFICULTY_LADDER_MODE } from "../agents/skills/quiz/difficulty.js";
import { validatePhysicsOutline, type PhysicsOutline, type PhysicsGroups } from "../agents/skills/physics-station/outline.js";

/**
 * learning-prebuild-service — 学习计划预构建：计划快照 → 批量子任务规格（纯函数，无 IO）。
 *
 * 约定（用户已确认）：
 * - 一页一任务：一个概念的 intro/quiz 各自独立任务；
 * - **exercise 不建页**（2026-10-05 产品决策：预构建只留 intro + quiz，出题分级落到
 *   quiz 页内部，一页四档、每档至少 N 题，口径见 skills/quiz/difficulty.ts）；
 *   plan 里残留的 exercise 任务跳过不建页，LearningTaskType 本身不动（不动数据格式）；
 * - 前置诊断（probe 问卷）是聊天内问答，不进批量；
 * - review 任务不建页，直接跳过；
 * - 编号取英文意译加序号（调用方经 slugOf 传入，冻结时定一次、复用）；
 * - 文件名固定 `${nodeId}.html`（与 planner-turn 提示词一致）；
 * - 页面类型经 inputs.constraints.node_type 透传（inputs 无 node_type 字段）；
 *   page-gen 侧由框架在落盘时强制该值，不采信模型传值（金标见 page-gen-node-type.test.ts）。
 */

export interface PrebuildSlotResolvers {
  /** 概念名/标题 → 英文意译（S3 由冻结快照提供；测试注入确定性映射） */
  slugOf: (name: string) => string;
  /** 条目 → 父节点 id（S3 按存放规则实现：核心与扩展收拢母节点、前置看耦合散放） */
  parentIdOf: (slot: { kind: "concept" | "application" | "extension"; concept: string }) => string;
}

/** 页型（放置阶段用：intro 是概念讲解页/应用页，exercise/quiz 是讲解页的子页） */
export type PrebuildTaskType = "intro" | "exercise" | "quiz" | "application" | "extension";

/** 计划槽位：批量任务与计划条目的一一对照（S4 回填用，随批次落 sidecar） */
export interface PrebuildSlot {
  node_id: string;
  kind: "concept-task" | "physics-child" | "application" | "extension";
  /** 页型。缺省 = 老 sidecar（放置阶段跳过，行为退回旧版） */
  task_type?: PrebuildTaskType;
  /**
   * 期望父节点 id（冻结时算好）：
   *  - intro / application / extension → 计划母节点（力学）
   *  - exercise / quiz → 本概念的讲解页节点（讲解页为其父；讲解页缺失时回落母节点）
   * 放置阶段（prebuild-followup）按它把页面搬到正确位置并排序。
   */
  parent_node_id?: string;
  concept_id?: string;
  task_index?: number;
  child_order?: number;
  application_id?: string;
  extension_id?: string;
  label: string;
}

export interface PrebuildSidecar {
  plan_id: string;
  scope: PlanPrebuildScope;
  slots: PrebuildSlot[];
  /** 计划母节点 id（力学）；缺省 = 老 sidecar，放置阶段跳过 */
  plan_parent_node_id?: string;
  /** 概念 id 按计划顺序（与 specs 生成顺序同源：topoOrder(plan.concepts)） */
  concept_order?: string[];
  /** planning 阶段持久化纲要，供重启恢复时使用。 */
  physics_outlines?: Readonly<Record<string, PhysicsOutline>>;
  /** 此批次的精讲纲要由后台按知识点生成，旧批次缺省为 false。 */
  physics_deep_teaching?: boolean;
  physics_groups?: PhysicsGroups;
  /** 精讲任务 planning 中断时，保留生成 ID 所用的映射。 */
  physics_slugs?: Readonly<Record<string, string>>;
  /** 收尾重排标记：已做过的老批次不再重排（增量放置不受此字段限制） */
  placement_normalized?: boolean;
}

export interface PlanToSpecsOptions {
  scope: PlanPrebuildScope;
  resolvers: PrebuildSlotResolvers;
  /** 默认 true：已回填 node_id 的槽位跳过（幂等重跑不重复建页） */
  skipFilled?: boolean;
  /** 仅明确请求精讲的概念提供纲要；未提供时保持原来的预构建行为。 */
  physicsOutlines?: Readonly<Record<string, PhysicsOutline>>;
  existingNodes?: Readonly<Record<string, { label: string; html_files: readonly string[]; children: readonly string[] }>>;
}

const TASK_LABEL: Record<string, string> = {
  intro: "讲解",
  quiz: "测验",
  application: "应用",
};

const TASK_NODE_TYPE: Record<string, string> = {
  intro: "page:intro",
  quiz: "page:quiz",
  application: "page:intro",
};

/**
 * 预构建题页的难度信号（经 inputs.constraints.difficulty 透传给 page-gen）。
 *
 * 为什么只有 quiz、且走页内梯度：产品决策 2026-10-05——预构建**不再建练习页**，
 * 每个概念只留一个测验页。分级不能因此消失，所以难度落到**页内**：一页四档、每档
 * 至少 N 题（口径见 difficulty.ts，本文件不另立一份）。
 *
 * 现场事故对照：此前这里是 `{"page:exercise": "intermediate", "page:quiz": "challenge"}`
 * —— 每个概念一页练习、难度钉死中间档，basic/advanced 两档永远缺席；那份硬编码还是
 * difficulty.ts 明令禁止的「第二份真相源」。
 */
const QUIZ_DIFFICULTY = DIFFICULTY_LADDER_MODE;

/** Kahn 拓扑序（与 learning-plan-service computeNext 同语义；死锁兜底保数组序） */
export function topoOrder(concepts: LearningConceptEntry[]): LearningConceptEntry[] {
  const byId = new Map(concepts.map((c) => [c.id, c]));
  const resolved = new Set<string>();
  const pool = [...concepts];
  const order: LearningConceptEntry[] = [];
  let progress = true;
  while (progress && pool.length > 0) {
    progress = false;
    for (let i = 0; i < pool.length; i++) {
      const deps = pool[i].depends_on.filter((d) => byId.has(d));
      if (deps.every((d) => resolved.has(d))) {
        const next = pool.splice(i, 1)[0];
        resolved.add(next.id);
        order.push(next);
        progress = true;
        break;
      }
    }
  }
  return [...order, ...pool];
}

/** 板块映射如有提供，必须完整覆盖本次知识点，不能悄悄平铺缺失项。 */
export function validatePhysicsGroupCoverage(plan: LearningPlan, scope: PlanPrebuildScope, groups: PhysicsGroups): void {
  const ordered = topoOrder(plan.concepts);
  const selected = scope === "first" ? ordered.slice(0, 1) : ordered;
  for (const entry of selected) {
    if (!groups[entry.id]) throw new Error(`知识点「${entry.concept}」缺少板块归属`);
  }
  for (const id of Object.keys(groups)) {
    if (!ordered.some((entry) => entry.id === id)) throw new Error(`板块归属引用了不存在的计划知识点：${id}`);
  }
  const byId = new Map<string, string>();
  const byLabel = new Map<string, string>();
  for (const group of Object.values(groups)) {
    if ((byId.has(group.id) && byId.get(group.id) !== group.label) || (byLabel.has(group.label) && byLabel.get(group.label) !== group.id)) {
      throw new Error(`物理板块 ID 与名称不一致：${group.label}`);
    }
    byId.set(group.id, group.label);
    byLabel.set(group.label, group.id);
  }
}

/** 保证输出内 nodeId 唯一且合法（DEV extension-2 事故）：
 *  - 去重后缀用 math2 风格（直接缀数字），禁用 -2 风格（数字段头非法，见 docs/node-id约束.md §38）；
 *  - 回退/format 用 plan-page1 风格（page1 段首字母，合法）；
 *  - 终值必过 NODE_ID_RE，不过则回退，绝不产出非法 spec（下游 fail-fast 会整批失败）。 */
function uniqueNodeId(base: string, used: Set<string>, fallbackCounter: { n: number }): string {
  let candidate = sanitizeId(base);
  if (!NODE_ID_RE.test(candidate)) candidate = `plan-page${fallbackCounter.n++}`;
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  let i = 2;
  while (used.has(`${candidate}${i}`)) i++;
  const final = `${candidate}${i}`;
  if (!NODE_ID_RE.test(final)) {
    const fb = `plan-page${fallbackCounter.n++}`;
    used.add(fb);
    return fb;
  }
  used.add(final);
  return final;
}

export function planToSpecsWithSlots(
  plan: LearningPlan,
  opts: PlanToSpecsOptions,
): { specs: SubTaskSpec[]; slots: PrebuildSlot[]; conceptOrder: string[] } {
  const skipFilled = opts.skipFilled ?? true;
  const ordered = topoOrder(plan.concepts);
  const includedConcepts = opts.scope === "first" ? ordered.slice(0, 1) : ordered;
  if (opts.physicsOutlines) {
    for (const entry of includedConcepts) {
      if (!opts.physicsOutlines[entry.id]) throw new Error(`缺少知识点「${entry.concept}」的物理精讲纲要`);
      if (!entry.tasks.some((task) => task.task_type === "intro")) throw new Error(`知识点「${entry.concept}」缺少讲解任务，无法绑定精讲子节点`);
    }
    for (const id of Object.keys(opts.physicsOutlines)) {
      if (!includedConcepts.some((entry) => entry.id === id)) throw new Error(`物理精讲纲要不属于本次构建范围：${id}`);
    }
  }
  const specs: SubTaskSpec[] = [];
  const slots: PrebuildSlot[] = [];
  const used = new Set<string>();
  const fallbackCounter = { n: 1 };
  /** 概念讲解页 nodeId（依赖边用；跳过槽位沿用已回填值） */
  const introNodeOf = new Map<string, string>();

  const push = (
    nodeId: string,
    parentId: string,
    nodeType: string,
    description: string,
    dependsOn: string[],
    slot: PrebuildSlot,
  ): void => {
    // 讲解/应用页不背难度；测验页走页内四档梯度（分级不能因不分页而消失）。
    const difficulty = nodeType === "page:quiz" ? QUIZ_DIFFICULTY : undefined;
    specs.push({
      type: "page-gen",
      description,
      acceptanceCriteria: ["节点已创建", "HTML 文件已生成"],
      inputs: {
        nodeId,
        parentId,
        htmlFilename: `${nodeId}.html`,
        constraints: difficulty
          ? { node_type: nodeType, difficulty }
          : { node_type: nodeType },
      },
      dependsOn,
    });
    slots.push(slot);
  };

  const addPhysicsChildren = (entry: LearningConceptEntry, parentId: string, parentIsNew: boolean): void => {
    const outline = opts.physicsOutlines?.[entry.id];
    if (!outline) return;
    const checked = validatePhysicsOutline(outline);
    if (!checked.success || checked.outline.concept !== entry.concept) {
      throw new Error(`物理精讲纲要无效或与计划概念不匹配：${entry.concept}`);
    }
    checked.outline.children.forEach((child, index) => {
      const childId = child.id;
      if (used.has(childId)) throw new Error(`物理精讲子节点 ID 冲突：${childId}`);
      used.add(childId);
      const existing = opts.existingNodes?.[childId];
      if (existing) {
        if (!opts.existingNodes?.[parentId]?.children.includes(childId) || existing.label !== child.title || existing.html_files.length === 0) {
          throw new Error(`物理精讲子节点 ID 冲突或已有节点无页面：${childId}`);
        }
        slots.push({ node_id: childId, kind: "physics-child", task_type: "intro", parent_node_id: parentId, concept_id: entry.id, child_order: index, label: child.title });
        return;
      }
      push(childId, parentId, "page:intro", `为「${entry.concept}」的子节点「${child.title}」生成讲解页。学习目标：${child.objective}。内容范围：${child.scope}。`, parentIsNew ? [parentId] : [], {
        node_id: childId,
        kind: "physics-child",
        task_type: "intro",
        parent_node_id: parentId,
        concept_id: entry.id,
        child_order: index,
        label: child.title,
      });
    });
  };

  for (const entry of includedConcepts) {
    const slug = opts.resolvers.slugOf(entry.concept);
    const parentId = opts.resolvers.parentIdOf({ kind: "concept", concept: entry.concept });
    for (let taskIndex = 0; taskIndex < entry.tasks.length; taskIndex++) {
      const task = entry.tasks[taskIndex];
      const taskType = task.task_type;
      // review 不建页；**exercise 也不再建页**（产品决策 2026-10-05：预构建只留 intro + quiz，
      // 分级落到 quiz 页内部）。其余未知类型同样跳过（映射表就是白名单）。
      if (taskType !== "intro" && taskType !== "quiz") continue;
      const label = TASK_LABEL[taskType];
      const nodeType = TASK_NODE_TYPE[taskType];
      if (!label || !nodeType) continue;
      if (skipFilled && (task.node_id || (taskType === "intro" && entry.node_id))) {
        if (taskType === "intro") {
          const existing = task.node_id ?? entry.node_id ?? "";
          introNodeOf.set(entry.id, existing);
          addPhysicsChildren(entry, existing, false);
        }
        continue;
      }
      const nodeId = uniqueNodeId(`${slug}-${taskType}`, used, fallbackCounter);
      if (opts.physicsOutlines && !/^[a-z]+(-[a-z]+)*$/.test(nodeId)) {
        throw new Error(`精讲页 ID 不符合项目约束：${nodeId}；请为每个知识点提供不同的小写英文 slugs。`);
      }
      if (opts.physicsOutlines && opts.existingNodes?.[nodeId]) {
        throw new Error(`精讲页 ID 与已有节点冲突：${nodeId}；请核对已有知识点或更换 slugs。`);
      }
      const dependsOn: string[] = [];
      // exercise/quiz 的期望父 = 本概念讲解页（讲解页缺失时回落母节点，不把子页扔到别处）
      let parentForSlot = parentId;
      if (taskType === "intro") {
        for (const depId of entry.depends_on) {
          const depIntro = introNodeOf.get(depId);
          if (depIntro) dependsOn.push(depIntro);
        }
        introNodeOf.set(entry.id, nodeId);
      } else {
        const intro = introNodeOf.get(entry.id);
        if (intro) {
          dependsOn.push(intro);
          parentForSlot = intro;
        }
      }
      push(nodeId, parentId, nodeType, `为概念「${entry.concept}」生成${label}页`, dependsOn, {
        node_id: nodeId,
        kind: "concept-task",
        task_type: taskType,
        parent_node_id: parentForSlot,
        concept_id: entry.id,
        task_index: taskIndex,
        label: `${entry.concept}${label}页`,
      });
      if (taskType === "intro") addPhysicsChildren(entry, nodeId, true);
    }
  }

  if (opts.scope === "full") {
    for (const app of plan.applications) {
      if (skipFilled && app.node_id) continue;
      if (app.status === "done" || app.status === "skipped") continue;
      const slug = opts.resolvers.slugOf(app.title);
      const parentId = opts.resolvers.parentIdOf({ kind: "application", concept: app.title });
      const nodeId = uniqueNodeId(`${slug}-application`, used, fallbackCounter);
      const dependsOn = [...introNodeOf.values()].filter(Boolean);
      push(nodeId, parentId, "page:intro", `为综合应用「${app.title}」生成应用页`, dependsOn, {
        node_id: nodeId,
        kind: "application",
        task_type: "application",
        parent_node_id: parentId,
        application_id: app.id,
        label: app.title,
      });
    }
    for (const ext of plan.extensions) {
      if (skipFilled && ext.node_id) continue;
      if (ext.status === "done" || ext.status === "skipped") continue;
      const slug = opts.resolvers.slugOf(ext.title);
      const parentId = opts.resolvers.parentIdOf({ kind: "extension", concept: ext.title });
      const nodeId = uniqueNodeId(`${slug}-extension`, used, fallbackCounter);
      const dependsOn = ext.relates_to
        .map((id) => introNodeOf.get(id))
        .filter((v): v is string => !!v);
      push(nodeId, parentId, "page:intro", `为结合点「${ext.title}」生成扩展页`, dependsOn, {
        node_id: nodeId,
        kind: "extension",
        task_type: "extension",
        parent_node_id: parentId,
        extension_id: ext.id,
        label: ext.title,
      });
    }
  }

  // conceptOrder 与 specs 生成顺序同源（topoOrder）：放置阶段按它排母节点的 children
  return { specs, slots, conceptOrder: includedConcepts.map((c) => c.id) };
}

/** 薄包装：只要规格不要槽位（调用方不需要回填时用） */
export function planToSubTaskSpecs(plan: LearningPlan, opts: PlanToSpecsOptions): SubTaskSpec[] {
  return planToSpecsWithSlots(plan, opts).specs;
}

// ---------------------------------------------------------------------------
// S3 启动批量：计划快照 → 母节点归位 → 任务落盘 → 挂批次记录 → 触发后台执行
// ---------------------------------------------------------------------------

/** 后台执行器（agents 层注入默认实现：resumeFrom 续跑；测试注入桩） */
export interface PrebuildRunnerInput {
  batchId: string;
  userRequest: string;
  onProgress?: (event: unknown) => void;
}
export type PrebuildRunner = (input: PrebuildRunnerInput) => void;

export interface StartPrebuildArgs {
  planId: string;
  scope: PlanPrebuildScope;
  /** 概念名/标题 → 英文意译（LLM 在触发调用里给；缺省回落 sanitize） */
  slugs?: Record<string, string>;
  physicsOutlines?: Readonly<Record<string, PhysicsOutline>>;
  concurrency?: number;
}

export interface StartPrebuildDeps {
  dataDir: string;
  userId: string;
  plans: LearningPlanService;
  mapService: MapService;
  taskService: TaskBatchService;
  sessionId: string;
  selectedNodeId?: string | null;
  runner?: PrebuildRunner;
  idGen?: () => string;
  nowFn?: () => string;
  /** S9 B1 Skill 快照（冻结本；缺席即无快照，下游 fail-open）。 */
  skillSnapshot?: SkillSnapshot;
}

export interface StartPrebuildResult {
  batch_id: string;
  task_count: number;
  parent_node_id: string;
}

/** 终态 reconciler 结果（C4-G1/G2：cancel/重启路径同步 plan.prebuild，确定性，无 LLM） */
export type ReconcilePrebuildResult =
  | "no-sidecar"
  | "batch-missing-synced-failed"
  | "batch-missing"
  | "batch-running"
  | "plan-missing"
  | "batch-mismatch"
  | "already-synced"
  | "synced-completed"
  | "synced-failed";

/**
 * 批次终态 → plan.prebuild 同步（C4-G1/G2）。
 *
 * 背景：同步 previously 只活在 runner 尾巴（runPrebuildBatchInBackground）；
 * 外部 cancel（cancelBatchJob）与进程重启绕过 runner，导致 batch 终态而
 * plan.prebuild 永远 running（C-S3 G1/G2 实测）。本函数是唯一的 runner 外同步点：
 * 终态 + sidecar 存在 + plan 仍指向本 batchId → setPrebuild 同步。running 批次
 * 不碰（runner 拥有同步权）；plan 已挂更新 batchId 不覆盖（防新运行被旧终态回写）。
 * 幂等，可重入。
 */
export async function reconcilePrebuildOnBatchTerminal(
  deps: { dataDir: string; userId: string; plans: LearningPlanService; taskService: TaskBatchService },
  batchId: string,
): Promise<ReconcilePrebuildResult> {
  const { dataDir, userId, plans, taskService } = deps;
  let sidecar: PrebuildSidecar | null = null;
  try {
    sidecar = (await fse.readJson(path.join(dataDir, userId, "tasks", `${batchId}.prebuild.json`))) as PrebuildSidecar;
  } catch {
    return "no-sidecar";
  }
  if (!sidecar || typeof sidecar.plan_id !== "string") return "no-sidecar";
  let batch: TaskBatch | null = null;
  try {
    batch = await taskService.readBatch(userId, batchId);
  } catch {
    batch = null;
  }
  const plan = await plans.getPlan(userId, sidecar.plan_id);
  if (!plan) return "plan-missing";
  if (plan.prebuild?.batch_id !== batchId) return "batch-mismatch";
  if (!batch) {
    // 批次文件已删（用户清数据/损坏）：plan 悬空 running 永远等不到终态 → 记 failed 收敛。
    if (plan.prebuild.status === "running") {
      await plans.setPrebuild(userId, plan.id, { batch_id: batchId, scope: sidecar.scope, status: "failed" });
      return "batch-missing-synced-failed";
    }
    return "batch-missing";
  }
  if (batch.status !== "completed" && batch.status !== "failed") return "batch-running";
  const expected = batch.status === "completed" ? "completed" : "failed";
  if (plan.prebuild.status === expected) return "already-synced";
  await plans.setPrebuild(userId, plan.id, { batch_id: batchId, scope: sidecar.scope, status: expected });
  return expected === "completed" ? "synced-completed" : "synced-failed";
}

/** 母节点归位：按 goal_concept 找；没有则按学科归属（物理/化学/生物/数学/语文/英语）新建，挂对应学科下 */
export async function resolvePlanParentId(
  mapService: MapService,
  userId: string,
  goalConcept: string,
  slug: string,
  selectedNodeId?: string | null,
  goal?: string,
): Promise<string> {
  const full = await mapService.readFullMap(userId);
  const hit = Object.entries(full.nodes).find(([, n]) => n.label === goalConcept);
  if (hit) return hit[0];
  const anchor = await resolveDisciplineAnchor(mapService, userId, full, goalConcept, goal, selectedNodeId);
  const base = sanitizeId(slug);
  const stem = NODE_ID_RE.test(base) ? base : "plan-parent";
  let candidate = stem;
  let i = 2;
  // 去重同 uniqueNodeId：数字直接缀尾（math2 风格），-2 风格非法。
  // 用 hasOwnProperty 而非 in：full.nodes 是普通对象，in 会命中原型链
  //（如 slug=constructor 时 "constructor" in {} 为 true，误生成 constructor2）。
  while (Object.prototype.hasOwnProperty.call(full.nodes, candidate)) candidate = `${stem}${i++}`;
  await mapService.addNode(userId, anchor, { id: candidate, label: goalConcept });
  return candidate;
}

/** 与 readFullMap 的返回结构对齐（只需要 nodes/children 用于找学科） */
interface MapSnapshotLike {
  children: Array<{ id: string; label: string }>;
  nodes: Record<string, { label?: string; children: string[] }>;
}

/**
 * 学科锚点解析（DEV 事故修复）：决定计划母节点该挂在哪个已有节点下。
 *
 * 旧行为只认「selectedNodeId ?? 首个学科」：用户在数学下看着摸底测验页时触发建页，
 * 「力学」就成了那张测验页的子节点（既没进科学也没进物理）。
 * 现按 concept → 学科 的静态映射落位，缺二级学科（物理/化学/生物）则就地建一个。
 *
 * 兜底顺序（越靠前越"确定"）：
 *   ① 命中学科（如 力学→科学/物理）：学科缺 → 建；二级学科缺 → 建；返回二级学科 id；
 *   ② 旧锚点（selectedNodeId 合法 → 首个学科）；
 *   ③ 找不到才抛错。
 */
async function resolveDisciplineAnchor(
  mapService: MapService,
  userId: string,
  full: MapSnapshotLike,
  goalConcept: string,
  goal: string | undefined,
  selectedNodeId?: string | null,
): Promise<string> {
  const target = resolveDisciplineForConcept(goalConcept, goal);
  const byLabel = (label: string): string | undefined =>
    Object.entries(full.nodes).find(([, n]) => n.label === label)?.[0];
  if (target) {
    const subjectNodeId = target.subjectId
      ? (full.nodes[target.subjectId] ? target.subjectId : byLabel(target.subjectId))
      : undefined;
    if (target.discipline) {
      const disciplineNodeId = full.nodes[target.discipline.id] ? target.discipline.id : byLabel(target.discipline.label);
      if (disciplineNodeId) return disciplineNodeId;
      if (subjectNodeId) {
        await mapService.addNode(userId, subjectNodeId, {
          id: target.discipline.id,
          label: target.discipline.label,
          node_type: "knowledge",
        });
        return target.discipline.id;
      }
    } else if (subjectNodeId) {
      return subjectNodeId;
    }
  }
  const legacy =
    (selectedNodeId && full.nodes[selectedNodeId] ? selectedNodeId : undefined) ??
    full.children[0]?.id;
  if (legacy) return legacy;
  throw new Error("learning-prebuild: 地图为空，无法创建计划母节点");
}

function defaultBatchId(): string {
  return `prebuild-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 快照任务树装配（B7 二期抽取：startPrebuildBatch 与 materialize 共用，逐字节同形）。
 * taskId == nodeId（回填对照 key）；root 为编排占位。
 *
 * 自依赖边防御（batch-36536 事故）：spec.dependsOn 含自身 nodeId（== taskId）
 * 会让 dispatch 拓扑谓词永远判未就绪，批次 planning 假死且重启空转。
 * 此处组装即剥离自边（其他依赖原样保留）；派发侧同样忽略自边并告警
 * （存量批次自救，见 orchestrator.ts dispatchPendingTasks）。
 */
export function buildPrebuildTasks(
  specs: SubTaskSpec[],
  userRequest: string,
  now: string,
): Record<string, TaskNode> {
  const nodeIds = specs.map((s) => s.inputs.nodeId ?? "");
  const tasks: Record<string, TaskNode> = {
    root: {
      id: "root",
      parentId: null,
      type: "explore",
      spec: { type: "explore", description: userRequest, acceptanceCriteria: [], inputs: {} },
      status: "running",
      childIds: nodeIds,
      attempt: 0,
      createdAt: now,
    },
  };
  for (const spec of specs) {
    const taskId = spec.inputs.nodeId ?? "";
    const dependsOn = (spec.dependsOn ?? []).filter((d) => d !== taskId);
    const cleanSpec = dependsOn.length === (spec.dependsOn ?? []).length
      ? spec
      : { ...spec, dependsOn };
    tasks[taskId] = {
      id: taskId,
      parentId: "root",
      type: "page-gen",
      spec: cleanSpec,
      status: "pending",
      childIds: [],
      attempt: 0,
      createdAt: now,
    };
  }
  return tasks;
}

export async function startPrebuildBatch(
  deps: StartPrebuildDeps,
  args: StartPrebuildArgs,
): Promise<StartPrebuildResult> {
  const { userId, plans, mapService, taskService } = deps;
  const now = deps.nowFn?.() ?? new Date().toISOString();
  const plan = await plans.getPlan(userId, args.planId);
  if (!plan) throw new Error(`learning-prebuild: plan not found: ${args.planId}`);
  if (plan.prebuild?.status === "running") {
    throw new Error(`learning-prebuild: 预构建已在进行中（batch ${plan.prebuild.batch_id}），请勿重复启动`);
  }
  const slugOf = (name: string): string => sanitizeId(args.slugs?.[name] ?? name);
  if (args.physicsOutlines) planToSpecsWithSlots(plan, { scope: args.scope, resolvers: { slugOf, parentIdOf: () => "root" }, physicsOutlines: args.physicsOutlines });
  const parentNodeId = await resolvePlanParentId(
    mapService,
    userId,
    plan.goal_concept,
    slugOf(plan.goal_concept),
    deps.selectedNodeId,
    plan.goal,
  );
  const specsWithSlots = planToSpecsWithSlots(plan, {
    scope: args.scope,
    resolvers: { slugOf, parentIdOf: () => parentNodeId },
    skipFilled: true,
    ...(args.physicsOutlines ? { physicsOutlines: args.physicsOutlines } : {}),
    ...(args.physicsOutlines ? { existingNodes: (await mapService.readFullMap(userId)).nodes } : {}),
  });
  const { specs, slots, conceptOrder } = specsWithSlots;
  if (specs.length === 0) throw new Error("learning-prebuild: 无需预构建（无待建页面）");
  const batchId = deps.idGen?.() ?? defaultBatchId();
  const userRequest = `预构建学习计划「${plan.goal}」${args.scope === "full" ? "全部页面" : "第一批页面"}`;
  const tasks = buildPrebuildTasks(specs, userRequest, now);
  const batch: TaskBatch = {
    _version: CURRENT_TASK_BATCH_VERSION,
    batchId,
    userRequest,
    parentSessionId: deps.sessionId,
    status: "running",
    concurrency: args.concurrency ?? 2,
    rootTaskId: "root",
    // S9 B1：有快照才写键（缺席 ⇒ 老形状，下游 fail-open）
    ...(deps.skillSnapshot ? { skillSnapshot: deps.skillSnapshot } : {}),
    tasks,
    createdAt: now,
    updatedAt: now,
    // DEV prebuild 查看 Invalid traceId 事故：批次创建即分配真 traceId（禁空串），
    // 后台 resume 续跑复用它（见 runOrchestrator traceId 入参），Debug 页按 batch.traceId 查看才找得到。
    traceId: generateTraceId(),
  };
  // B-fix W10：首写收进锁（防与 runner 首读交错；与 W12 同理）。
  // 碰撞 guard：同 batchId 已存在则拒写（防 Date.now+random 碰撞覆盖终态，I5）。
  await taskService.withBatchWrite(userId, batchId, async () => {
    let exists = false;
    try {
      await taskService.readBatch(userId, batchId);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) throw new Error(`learning-prebuild: batchId 碰撞 ${batchId} 已存在，拒绝覆盖`);
    await taskService.writeBatch(userId, batch);
  });
  const sidecar: PrebuildSidecar = {
    plan_id: plan.id,
    scope: args.scope,
    slots,
    plan_parent_node_id: parentNodeId,
    concept_order: conceptOrder,
    ...(args.physicsOutlines ? { physics_outlines: args.physicsOutlines } : {}),
  };
  await fse.ensureDir(path.join(deps.dataDir, userId, "tasks"));
  await fse.writeJson(path.join(deps.dataDir, userId, "tasks", `${batchId}.prebuild.json`), sidecar, { spaces: 2 });
  await plans.setPrebuild(userId, plan.id, { batch_id: batchId, scope: args.scope, status: "running" });
  // trace 建档：Debug 页按 batch.traceId 查看至少能看到创建事件（空 trace 之前报 Invalid）。
  // 建档失败不僵死批次（batch 已落盘，trace 只是可观测性）：记日志继续。
  try {
    await appendTraceLog(deps.dataDir, userId, batch.traceId, {
      trace_id: batch.traceId,
      event: "prebuild_batch_created",
      batch_id: batchId,
      plan_id: plan.id,
      scope: args.scope,
      task_count: specs.length,
    });
  } catch (err) {
    const { logWarn } = await import("./logger.js");
    logWarn("learning-prebuild: trace 建档失败（批次照常启动）", {
      userId, batchId, err: err instanceof Error ? err.message : String(err),
    });
  }
  deps.runner?.({ batchId, userRequest });
  return { batch_id: batchId, task_count: specs.length, parent_node_id: parentNodeId };
}

export interface MaterializePrebuildDeps {
  dataDir: string;
  userId: string;
  plans: LearningPlanService;
  mapService: MapService;
  taskService: TaskBatchService;
}

export interface MaterializePrebuildArgs {
  batchId: string;
  planId: string;
  scope: PlanPrebuildScope;
  slugs?: Record<string, string>;
  selectedNodeId?: string | null;
}

export interface MaterializePrebuildResult {
  /** true = 已按快照重建任务树 + 写 sidecar */
  replaced: boolean;
  reason: "materialized" | "sidecar-exists" | "batch-mismatch";
  /** 快照任务数（spec 数） */
  taskCount: number;
  /** 改写前批次内 planner 产物任务数（审计对照；快照为准的证据） */
  plannerTaskCount: number;
}

/**
 * B7 二期：planning 后二次改写（orchestrator Phase 1 → Phase 2 之间调用）。
 *
 * 按 plan 快照重建任务树（taskId==nodeId）+ 写 sidecar。planner 本轮产物仅计数
 * 做审计对照，不参与改写（C-S3：planner 写不出 taskId==nodeId + slots 语义）。
 *
 * 跳过语义（幂等，不覆盖）：
 *  · 已有非空 sidecar ⇒ 预置批次/重启，直接返回（快照树已在，无事可做）；
 *  · plan.prebuild.batch_id 与本 batchId 不符 ⇒ 返回 batch-mismatch（不碰别人的批次；
 *    调用方照常派发 planner 树，缺 slots 时回填逐任务告警）。
 * plan.prebuild 挂载不动（starter 已置 running；终态同步走 reconciler）。
 */
export async function materializePrebuildAfterPlanning(
  deps: MaterializePrebuildDeps,
  args: MaterializePrebuildArgs,
): Promise<MaterializePrebuildResult> {
  const { dataDir, userId, plans, mapService, taskService } = deps;
  const sidecarPath = path.join(dataDir, userId, "tasks", `${args.batchId}.prebuild.json`);
  const batch = await taskService.readBatch(userId, args.batchId);
  const plannerTaskCount = Object.values(batch.tasks).filter((t) => t.id !== batch.rootTaskId).length;
  let existing: PrebuildSidecar | null = null;
  try {
    existing = (await fse.readJson(sidecarPath)) as PrebuildSidecar;
  } catch {
    existing = null;
  }
  if (existing && existing.slots.length > 0) {
    return { replaced: false, reason: "sidecar-exists", taskCount: existing.slots.length, plannerTaskCount };
  }
  const plan = await plans.getPlan(userId, args.planId);
  if (!plan) throw new Error(`materialize: plan not found: ${args.planId}`);
  if (plan.prebuild?.batch_id !== args.batchId) {
    const { logWarn } = await import("./logger.js");
    logWarn("materialize: plan 挂载与批次不符，跳过改写（不覆盖他人批次）", {
      userId, batchId: args.batchId, planId: args.planId, mounted: plan.prebuild?.batch_id ?? null,
    });
    return { replaced: false, reason: "batch-mismatch", taskCount: 0, plannerTaskCount };
  }
  const savedSlugs = existing?.physics_slugs ?? args.slugs;
  const slugOf = (name: string): string => sanitizeId(savedSlugs?.[name] ?? name);
  const parentNodeId = existing?.physics_outlines && existing.plan_parent_node_id ? existing.plan_parent_node_id : await resolvePlanParentId(
    mapService,
    userId,
    plan.goal_concept,
    slugOf(plan.goal_concept),
    args.selectedNodeId,
    plan.goal,
  );
  const groupParents = new Map<string, string>();
  if (existing?.physics_groups) {
    const map = await mapService.readFullMap(userId);
    const groupLabels = new Map<string, string>();
    const labelIds = new Map<string, string>();
    const createdGroups = new Map<string, string>();
    for (const entry of topoOrder(plan.concepts)) {
      const group = existing.physics_groups[entry.id];
      if (!group || (args.scope === "first" && entry.id !== topoOrder(plan.concepts)[0]?.id)) continue;
      const label = groupLabels.get(group.id);
      if (label && label !== group.label) throw new Error(`物理板块 ID ${group.id} 对应多个名称`);
      const sameLabelId = labelIds.get(group.label);
      if (sameLabelId && sameLabelId !== group.id) throw new Error(`物理板块「${group.label}」对应多个 ID`);
      groupLabels.set(group.id, group.label);
      labelIds.set(group.label, group.id);
      const created = createdGroups.get(group.id);
      if (created) { groupParents.set(entry.concept, created); continue; }
      const parent = map.nodes[parentNodeId];
      const matching = parent?.children.find((id) => map.nodes[id]?.label === group.label);
      if (matching) { groupParents.set(entry.concept, matching); continue; }
      let nodeId = group.id;
      while (map.nodes[nodeId] || [...createdGroups.values()].includes(nodeId)) nodeId += "-group";
      await mapService.addNode(userId, parentNodeId, { id: nodeId, label: group.label });
      createdGroups.set(group.id, nodeId);
      groupParents.set(entry.concept, nodeId);
    }
  }
  const { specs, slots, conceptOrder } = planToSpecsWithSlots(plan, {
    scope: args.scope,
    resolvers: { slugOf, parentIdOf: ({ kind, concept }) => kind === "concept" ? groupParents.get(concept) ?? parentNodeId : parentNodeId },
    skipFilled: true,
    ...(existing?.physics_outlines ? { physicsOutlines: existing.physics_outlines } : {}),
    ...(existing?.physics_outlines ? { existingNodes: (await mapService.readFullMap(userId)).nodes } : {}),
  });
  const now = new Date().toISOString();
  const tasks = buildPrebuildTasks(specs, batch.userRequest, now);
  await taskService.withBatchWrite(userId, args.batchId, async () => {
    const fresh = await taskService.readBatch(userId, args.batchId);
    fresh.tasks = tasks;
    fresh.updatedAt = now;
    await taskService.writeBatch(userId, fresh);
  });
  const sidecar: PrebuildSidecar = {
    plan_id: plan.id,
    scope: args.scope,
    slots,
    plan_parent_node_id: parentNodeId,
    concept_order: conceptOrder,
    ...(existing?.physics_outlines ? { physics_outlines: existing.physics_outlines } : {}),
    ...(existing?.physics_slugs ? { physics_slugs: existing.physics_slugs } : {}),
    ...(existing?.physics_deep_teaching ? { physics_deep_teaching: true } : {}),
    ...(existing?.physics_groups ? { physics_groups: existing.physics_groups } : {}),
  };
  await fse.ensureDir(path.join(dataDir, userId, "tasks"));
  await fse.writeJson(sidecarPath, sidecar, { spaces: 2 });
  return { replaced: true, reason: "materialized", taskCount: specs.length, plannerTaskCount };
}
