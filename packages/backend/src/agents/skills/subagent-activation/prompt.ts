/**
 * prompt.ts — B2 分类器 system prompt 单源头（重构 S12，GATE-1 定案 e）。
 *
 * planner 与 page-gen 共用同一份 prompt（角色 + 输入说明 + 输出格式 + 两条规则）。
 * 纯函数，无 IO/LLM。改措辞 ⇒ 下游行为变但 hash 无锁（分类器是独立小调用，不进录制 prompt_hash）。
 */
export interface ClassifierPromptInput {
  /** 任务描述（planner 传 batch userRequest；page-gen 传 spec description）。 */
  readonly taskDescription: string;
  /** 验收标准（无时传空数组，渲染为"无"）。 */
  readonly acceptanceCriteria: ReadonlyArray<string>;
  /** 快照 manifest（注册序，name + description）。 */
  readonly manifest: ReadonlyArray<{ readonly name: string; readonly description: string }>;
  /** 已继承免判表（B1 名单）：这些已有全文，绝不再选。 */
  readonly inheritedNames: ReadonlyArray<string>;
}

export function buildClassifierPrompt(input: ClassifierPromptInput): string {
  const criteria = input.acceptanceCriteria.length > 0
    ? input.acceptanceCriteria.map((c) => `- ${c}`).join("\n")
    : "无";
  const manifest = input.manifest
    .map((m) => `- ${m.name}: ${m.description}`)
    .join("\n");
  const inherited = input.inheritedNames.length > 0
    ? input.inheritedNames.join("、")
    : "无";
  return `你是批量任务的 Skill 分类器：只看任务，决定补激活哪些 Skill。
你的输出会被程序解析，决定哪些 Skill 全文拼进执行 prompt——选多浪费、选错误导。

任务描述：
${input.taskDescription}

验收标准：
${criteria}

按需 Skill 清单（只能从这里选）：
${manifest}

已继承免判表（B1 已带全文，绝不再选）：${inherited}

规则：
1. 只选触发场景命中的 Skill：任务落在其 description 触发面内（含应当遵守的约定，如页面规范、标记要求）就选；已继承的不选；风马牛不相及的一律不选。
2. 只输出 JSON 字符串数组，如 ["timer"]；无需追补输出 []。不要输出其他任何文字。`;
}
