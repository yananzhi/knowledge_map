import { logWarn } from "./logger.js";
import type { MapService } from "./map-service.js";
import type { PrebuildSidecar, PrebuildSlot } from "./learning-prebuild-service.js";

/**
 * learning-prebuild-placement — 预构建「放置阶段」：把批量建出来的页面摆到正确位置。
 *
 * 背景（DEV 事故 2026-10-04，力学计划）：page-gen 子 agent 建页时只知道
 * 「nodeId + parentId」，父节点在冻结时被写死成计划母节点（力学），
 * 于是 32 个页面全部平铺在力学下；而 children 的**先后顺序**由并发 2 的
 * 完成竞速决定（`children.push` 追加序），与学习计划的顺序无关。
 *
 * 本模块在**不改任务树、不改 spec** 的前提下修正这两件事：
 *   ① 位置：讲解页/应用页挂母节点；练习/测验挂本概念的讲解页；
 *   ② 顺序：母节点下按「概念计划序（讲解页在前）+ 应用/扩展」，讲解页下按「练习在前」。
 *
 * 顺序的**信源是 sidecar**（冻结时一次算定），不依赖 node_type、不依赖 LLM 产出。
 * 兜底：讲解页没建成功时，该概念的练习/测验回落到母节点（不扔到别处、不丢页面）。
 *
 * 所有函数走「读快照 → 只在内存算 → 逐条应用 MapService 调用」，
 * 不做隐藏的批量写（不要 read-modify-write 整个 map：并发建页会丢改动）。
 */

/** 单条节点在父节点 children 里的排序键 */
interface ChildOrderKey {
  /** 所属概念在计划里的序号（应用/扩展 = 概念数 + 其自身序号）；无归属排最后 */
  rank: number;
  /** 概念内部次序：讲解页 0、练习 1、测验 2、其他 3 */
  sub: number;
}

const SUB_INTRO = 0;
const SUB_EXERCISE = 1;
const SUB_QUIZ = 1000000;
const SUB_OTHER = 3;

function subRankOf(slot: PrebuildSlot | undefined): number {
  if (slot?.kind === "physics-child") return (slot.child_order ?? 0) + 1;
  switch (slot?.task_type) {
    case "intro":
    case "application":
    case "extension":
      return SUB_INTRO;
    case "exercise":
      return SUB_EXERCISE;
    case "quiz":
      return SUB_QUIZ;
    default:
      return SUB_OTHER;
  }
}

/**
 * 位置保持的归并排序：`base` 是现有子节点顺序（可能含非本批次的"原住民"），
 * `ordered` 是本批次节点的期望相对顺序。结果 = base 中属于 ordered 的位置按新序填入，
 * 非 ordered 成员留在原位。
 *
 * 为什么不是直接拼一个新数组：母节点/讲解页下可能已有用户手工建的其他节点
 * （如力学下先放了一页笔记），重排不该让它们跳位。
 */
export function mergeSiblingOrder(base: readonly string[], ordered: readonly string[]): string[] {
  if (ordered.length === 0) return [...base];
  const queue = ordered.filter((id) => base.includes(id));
  if (queue.length === 0) return [...base];
  let i = 0;
  return base.map((id) => (ordered.includes(id) ? (queue[i++] ?? id) : id));
}

/** 按 sidecar 语义算出「某父节点下本批次节点的期望顺序」（不含非本批次节点，由 merge 保持位置） */
function desiredOrderUnder(
  parentId: string,
  slots: readonly PrebuildSlot[],
  keys: Map<string, ChildOrderKey>,
): string[] {
  const members = slots
    .filter((s) => (s.parent_node_id ?? "") === parentId)
    .map((s) => s.node_id)
    .filter((id, i, arr) => arr.indexOf(id) === i);
  return members.sort((a, b) => compareKey(keys.get(a), keys.get(b), a, b));
}

function compareKey(a: ChildOrderKey | undefined, b: ChildOrderKey | undefined, aId: string, bId: string): number {
  const ka = a ?? { rank: Number.MAX_SAFE_INTEGER, sub: SUB_OTHER };
  const kb = b ?? { rank: Number.MAX_SAFE_INTEGER, sub: SUB_OTHER };
  if (ka.rank !== kb.rank) return ka.rank - kb.rank;
  if (ka.sub !== kb.sub) return ka.sub - kb.sub;
  return aId < bId ? -1 : aId > bId ? 1 : 0; // 同键稳定（按 id 字典序，确定性）
}

/** 概念序号 + 概念内次序（信源：sidecar 的 concept_order + slot.task_type/concept_id） */
function buildOrderKeys(sidecar: PrebuildSidecar): Map<string, ChildOrderKey> {
  const conceptRank = new Map<string, number>();
  (sidecar.concept_order ?? []).forEach((id, i) => conceptRank.set(id, i));
  const fallbackRank = conceptRank.size;
  const keys = new Map<string, ChildOrderKey>();
  let extra = 0;
  for (const slot of sidecar.slots) {
    // 应用/扩展没有 concept_id（slot.concept_id === undefined），走 fallback：排在概念之后、按自身次序
    const key: ChildOrderKey = slot.concept_id !== undefined && conceptRank.has(slot.concept_id)
      ? { rank: conceptRank.get(slot.concept_id) ?? fallbackRank, sub: subRankOf(slot) }
      : { rank: fallbackRank + extra++, sub: subRankOf(slot) };
    keys.set(slot.node_id, key);
  }
  return keys;
}

/** 单节点的期望父（讲解页缺失时回落母节点） */
function expectedParentOf(
  slot: PrebuildSlot,
  sidecar: PrebuildSidecar,
  exists: (id: string) => boolean,
): string | undefined {
  const planParent = sidecar.plan_parent_node_id;
  const declared = slot.parent_node_id ?? planParent;
  if (!declared) return undefined;
  if (declared !== planParent && !exists(declared)) return slot.kind === "physics-child" ? undefined : planParent;
  return declared;
}

export interface PlacePrebuildSlotArgs {
  sidecar: PrebuildSidecar;
  /** 刚建好的节点 id（== 槽位 node_id） */
  nodeId: string;
}

/**
 * 增量放置（每次 `subtask_end: completed` 调用）：把单个页面搬到期望父，并让该父下的顺序收敛。
 *
 * 顺序重排发生在每个成员到达时，因此即使中途有页面失败，已到达的成员也已是正确相对顺序；
 * 全部完成后由 {@link normalizePrebuildPlacement} 收尾（幂等，补失败/漏排的父）。
 * 后台路径永不抛错：坏只记日志。
 */
export async function placePrebuildSlot(mapService: MapService, userId: string, args: PlacePrebuildSlotArgs): Promise<void> {
  const { sidecar, nodeId } = args;
  try {
    if (!sidecar.plan_parent_node_id) {
      return; // 老 sidecar（无放置信息）：行为退回旧版
    }
    const slot = sidecar.slots.find((s) => s.node_id === nodeId);
    if (!slot) return; // 非本批次槽位（理论上不会发生）
    const snapshot = await mapService.readFullMap(userId);
    const exists = (id: string): boolean => Object.prototype.hasOwnProperty.call(snapshot.nodes, id);
    if (!exists(nodeId)) return; // 子 agent 报了完成但没建出节点：无可放置
    const target = expectedParentOf(slot, sidecar, exists);
    if (!target || !exists(target)) {
      logWarn("prebuild-placement: 目标父节点不存在，跳过放置", { userId, nodeId, target: target ?? null });
      return;
    }
    const currentParent = findParentInSnapshot(snapshot.nodes, nodeId);
    if (currentParent !== target) {
      await mapService.moveNode(userId, nodeId, target);
    }
    await applyOrder(mapService, userId, target, sidecar);
  } catch (err) {
    logWarn("prebuild-placement: 单页放置失败（不阻塞建页）", {
      userId,
      nodeId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 收尾重排：把**每个已建出的槽位节点搬回期望父**，再对所有本批次父节点做顺序收敛。
 *
 * 为什么收尾也要搬（不只是排）：增量放置只在「该任务报完成」的那一刻跑；若那一刻
 * 讲解页还没建出来，练习/测验会回落母节点，之后再没人搬它们。收尾是本批次的最后一次
 * 兜底 —— 它同时覆盖：放置被并发打断、重启后 headless 重放、以及上述"先到子后到父"。
 * 幂等；老 sidecar（无放置信息）直接跳过。
 */
export async function normalizePrebuildPlacement(
  mapService: MapService,
  userId: string,
  sidecar: PrebuildSidecar,
): Promise<void> {
  try {
    if (!sidecar.plan_parent_node_id) return;
    const snapshot = await mapService.readFullMap(userId);
    const exists = (id: string): boolean => Object.prototype.hasOwnProperty.call(snapshot.nodes, id);
    // ① 先搬位置（父在子之后的到达序，必须靠这一步补救）
    for (const slot of sidecar.slots) {
      if (!exists(slot.node_id)) continue;
      const target = expectedParentOf(slot, sidecar, exists);
      if (!target || !exists(target)) continue;
      if (findParentInSnapshot(snapshot.nodes, slot.node_id) === target) continue;
      try {
        await mapService.moveNode(userId, slot.node_id, target);
        // 移动会改父的 children：更新本地视图，后续判定才不会拿旧快照做决定
        const from = findParentInSnapshot(snapshot.nodes, slot.node_id);
        if (from && snapshot.nodes[from]) {
          snapshot.nodes[from].children = snapshot.nodes[from].children.filter((c) => c !== slot.node_id);
        }
        if (!snapshot.nodes[target].children.includes(slot.node_id)) {
          snapshot.nodes[target].children.push(slot.node_id);
        }
      } catch (err) {
        logWarn("prebuild-placement: 收尾搬运失败（跳过该页）", {
          userId,
          nodeId: slot.node_id,
          target,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // ② 再排顺序（此时成员已在正确的父下）
    const targets = new Set<string>([sidecar.plan_parent_node_id]);
    for (const slot of sidecar.slots) {
      const parent = expectedParentOf(slot, sidecar, exists);
      if (parent) targets.add(parent);
    }
    for (const parentId of targets) {
      if (!exists(parentId)) continue;
      await applyOrder(mapService, userId, parentId, sidecar);
    }
  } catch (err) {
    logWarn("prebuild-placement: 收尾重排失败（不阻塞收尾）", {
      userId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 让某父节点下的本批次节点按 sidecar 顺序就位（位置保持归并；已在位则不写盘） */
async function applyOrder(
  mapService: MapService,
  userId: string,
  parentId: string,
  sidecar: PrebuildSidecar,
): Promise<void> {
  const parent = await mapService.readNode(userId, parentId);
  const keys = buildOrderKeys(sidecar);
  const desired = desiredOrderUnder(parentId, sidecar.slots, keys);
  if (desired.length === 0) return;
  const next = mergeSiblingOrder(parent.children, desired);
  if (next.length === parent.children.length && next.every((id, i) => id === parent.children[i])) return;
  try {
    await mapService.reorderChildren(userId, parentId, next);
  } catch (err) {
    // 与快照之间被并发建页改动过（children 集合变了）→ 让位，等收尾重排以最新快照收敛。
    // 这是竞态不是缺陷，故 warn 而非 error；收尾调用点会打印真正的问题。
    logWarn("prebuild-placement: 增量重排跳过（并发改动，待收尾收敛）", {
      userId,
      parentId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 在某快照里反查 nodeId 的父（按 children 索引；与 MapService 内部同语义） */
function findParentInSnapshot(
  nodes: Record<string, { children: string[] }>,
  nodeId: string,
): string | undefined {
  for (const [parentId, node] of Object.entries(nodes)) {
    if (parentId !== nodeId && node.children.includes(nodeId)) return parentId;
  }
  return undefined;
}
