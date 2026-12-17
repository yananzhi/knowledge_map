/**
 * delegation.ts — Skill 委托查表（C-大基础设施；M9 起由装配表派生）。
 *
 * 委托优先级 + 已知 Skill 集合同源一张表：`SKILL_ASSEMBLY.delegationOrder()`
 * （按表项 delegationRank 升序 = 原 learning > batch > recap 字面序）。
 * 第 4 Skill 起：definition.ts + 装配表 1 个表项，本文件一个字不动。
 *
 * ⚠️ 本模块处于 agent-flow 的模块环内，**不得在模块求值期读 SKILL_ASSEMBLY**
 * （否则 TDZ：`Cannot access 'SKILL_ASSEMBLY' before initialization`）。
 * 故两个派生常量放在表模块里、此处只 re-export（re-export 不求值）；函数体内的读取
 * （默认参数/调用）发生在模块图初始化完成后，安全。
 */
import { SKILL_ASSEMBLY } from "./assembly-table.js";
import { PHYSICS_STATION_SKILL_NAME } from "./physics-station/definition.js";

/** 已随成功启动的后台批次冻结的教学约定，不再单独启动执行轮。 */
export function backgroundDelegatedSkills(
  activated: ReadonlyArray<string>,
  backgroundStarted: boolean,
): string[] {
  return backgroundStarted && activated.includes(PHYSICS_STATION_SKILL_NAME)
    ? [PHYSICS_STATION_SKILL_NAME]
    : [];
}

export {
  SKILL_DELEGATION_PRIORITY,
  KNOWN_SKILL_NAMES,
} from "./assembly-table.js";

/**
 * 取下一个待委托 Skill：去重 + 排除已载入 + 按优先级取首个。
 * 无待委托（空/全载入/全未知）→ undefined（不委托）。
 *
 * `priority` 缺省用生产表序；装配表可注入的场景（M9 TC-M9-9 假 Skill）由调用方显式传入
 * `assembly.delegationOrder()`，使"加表项即可委托"端到端成立。
 */
export function nextPendingSkill(
  activated: ReadonlyArray<string>,
  loaded: ReadonlySet<string> | ReadonlyArray<string>,
  priority: ReadonlyArray<string> = SKILL_ASSEMBLY.delegationOrder(),
): string | undefined {
  const batch = nextPendingSkillBatch(activated, loaded, priority);
  return batch.length === 0 ? undefined : batch[0];
}

/**
 * A方案（同批委托）：取下一批待委托 Skill。
 *
 * 语义：按优先级序取出全部待委托者；凡"零工具 Skill"
 * （`isZeroTool(name)` 为真 ⇒ 无自带工具槽位，system 全文是其唯一载荷），
 * 无论排在有槽位者之前还是之后，都与本批一并返回，
 * 使它们在同一执行轮共同生效（建页轮一次看到全部约定全文）。
 *
 * 有工具槽位的 Skill（learning/batch/html-authoring/quiz/…）永远只返回单个：
 * 若批首有槽位者，本批 = [它] + 其后全部零工具者（工具集按批首装配无冲突）；
 * 若待委托全为零工具，本批 = 全部（工具集无新增，沿用 base）。
 * `isZeroTool` 缺席 ⇒ 退化为旧单委托（零行为变化）。
 *
 * 后台型边界（file-worker ③ 守护）：若待委托者中含后台型 Skill
 * （`isBackground(name)` 为真 ⇒ spawnsBackground，后台任务会并行开工），
 * 则本批只返回**优先级首个**（恒单委托）：后台型必须自己先走完自己的轮，
 * 文件约定轮随后才起 —— 否则约定全文会提前并入后台轮的 system，
 * 且写保护的"后台在场回退 batch 白名单"防线（防对冲直建）会被同批绕过。
 * `isBackground` 缺席 ⇒ 视为无后台型（旧行为）。
 */
export function nextPendingSkillBatch(
  activated: ReadonlyArray<string>,
  loaded: ReadonlySet<string> | ReadonlyArray<string>,
  priority: ReadonlyArray<string> = SKILL_ASSEMBLY.delegationOrder(),
  isZeroTool?: (name: string) => boolean,
  isBackground?: (name: string) => boolean,
): string[] {
  // ReadonlyArray/ReadonlySet 皆可迭代，统一拷成可查集（Array.isArray 收窄不了 readonly）。
  const loadedSet = new Set<string>(loaded as Iterable<string>);
  const pending = new Set<string>();
  for (const name of activated) {
    if (typeof name !== "string" || name.length === 0) continue;
    if (loadedSet.has(name)) continue;
    pending.add(name);
  }
  const ordered = [...priority].filter((name) => pending.has(name));
  if (ordered.length === 0) return [];
  if (!isZeroTool) return [ordered[0] as string];
  // 后台型在场 ⇒ 恒单委托（防对冲，后台轮优先）。
  if (isBackground && ordered.some((name) => isBackground(name))) {
    return [ordered[0] as string];
  }
  // 首个有槽位者：它 + 全部零工具者同批（工具集按它装配无冲突）；
  // 全零工具：一批全带走。
  const firstTooled = ordered.findIndex((name) => !isZeroTool(name));
  if (firstTooled < 0) return ordered;
  return [ordered[firstTooled] as string, ...ordered.filter((name) => isZeroTool(name))];
}
