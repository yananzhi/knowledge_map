/**
 * activate_skill 工具（B0 地基）。
 *
 * LLM 表达“我要用这个 Skill”的显式入口。工具只做名字校验与激活记录；
 * Skill 工具的实际加载由 Runtime 在 run 之间完成（后续切片）。
 * 未知 skill 返回 error 型结果供 LLM 自纠，不抛异常；唯一 catch 的是
 * 调用方 onActivated 回调抛错，转 error 结果。
 */

import { jsonSchema } from "ai";
import { z } from "zod";
import type { SkillActivation } from "./types.js";
import type { AgentToolDef, ToolResult } from "../tools/types.js";
import type { SkillRegistry } from "./loader.js";

export const ACTIVATE_SKILL_TOOL_NAME = "activate_skill";

export function formatSkillActivation(name: string, alreadyActive: boolean): string {
  return alreadyActive ? `Skill「${name}」已处于激活态` : `Skill「${name}」已激活`;
}

const activateSkillInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    skill: { type: "string" as const, description: "要激活的 Skill 名称，必须是 manifest 列表中的一项" },
    reason: { type: "string" as const, description: "激活理由（一句话），用于回放归因" },
  },
  required: ["skill", "reason"],
  additionalProperties: false,
});

const activateSkillArgsSchema = z.object({
  skill: z.string().min(1),
  reason: z.string().min(1),
});

export interface ActivateSkillToolOptions {
  onActivated?: (activation: SkillActivation) => void;
  /**
   * 未知名时的定制解释（S4：常驻/停用提示）。返回 undefined 用默认"未知 Skill，可用：…"文案。
   * 缺席 ⇒ 默认路径逐字节不变。
   */
  unavailableHint?: (name: string) => string | undefined;
}

export function makeActivateSkillTool(
  registry: SkillRegistry,
  opts?: ActivateSkillToolOptions,
): Record<string, AgentToolDef> {
  /** 本工具实例已激活集合（重复激活幂等成功，供 LLM 重试安全）。
   *  实例级状态：同一实例不得跨会话/跨用户复用，否则 already_active 会串台。
   *  接线时（B1）每个会话独立 makeActivateSkillTool。 */
  const activated = new Set<string>();

  return {
    [ACTIVATE_SKILL_TOOL_NAME]: {
      description:
        "当用户请求落入某个 Skill 的能力范围时调用，声明你要使用该 Skill。调用成功后 Runtime 会在下一 run 加载该 Skill 的工具与指令，当前 run 不直接可用。未知名称、缺理由时返回错误，按提示纠正后重试；不要重复激活已激活的 Skill（重复调用无害但浪费步骤）。",
      inputSchema: activateSkillInputSchema,
      readOnly: true,
      silent: false,
      mapDirty: false,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = activateSkillArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            success: false,
            result: "error",
            display: `activate_skill 参数校验失败: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
          };
        }
        const skill = parsed.data.skill.trim();
        const reason = parsed.data.reason.trim();
        if (skill.length === 0) {
          return {
            success: false,
            result: "error",
            display: "activate_skill 参数校验失败: skill: 不能为空或纯空白",
          };
        }
        if (reason.length === 0) {
          return {
            success: false,
            result: "error",
            display: "activate_skill 参数校验失败: reason: 不能为空或纯空白",
          };
        }
        let def;
        try {
          def = registry.get(skill);
        } catch (err) {
          return {
            success: false,
            result: "error",
            display: `activate_skill 查询失败: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        if (!def) {
          // S4：先问调用方有没有更具体的解释（常驻无需激活 / 已停用），没有才走默认未知文案。
          const hint = opts?.unavailableHint?.(skill);
          if (hint !== undefined) {
            return { success: false, result: "error", display: hint };
          }
          let available: string[];
          try {
            available = registry.list().map((d) => d.manifest.name);
          } catch (err) {
            return {
              success: false,
              result: "error",
              display: `activate_skill 查询失败: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
          return {
            success: false,
            result: "error",
            display:
              available.length === 0
                ? `未知 Skill「${skill}」，当前无可用 Skill`
                : `未知 Skill「${skill}」，可用：${available.join("、")}`,
          };
        }
        const alreadyActive = activated.has(skill);
        try {
          // await：兼容返回 Promise 的 onActivated，否则异步拒绝会逃逸成未处理拒绝并误报成功。
          await opts?.onActivated?.({ skill, reason });
        } catch (err) {
          return {
            success: false,
            result: "error",
            display: `activate_skill 回调失败: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        // 成功后才记入幂等集合：失败激活不得污染 already_active（否则重试谎报“已激活”）。
        activated.add(skill);
        const canonical = def.manifest.name;
        return {
          success: true,
          result: "success",
          display: formatSkillActivation(canonical, alreadyActive),
          data: { skill: canonical, already_active: alreadyActive },
        };
      },
    },
  };
}
