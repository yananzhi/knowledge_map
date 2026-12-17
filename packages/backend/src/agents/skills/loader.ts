/**
 * Skill 注册表（B0 地基，纯内存，无 IO）。
 *
 * 职责：注册/查询 Skill 定义 + 把 manifest 渲染成注入 system prompt 的描述段。
 * manifest 现阶段由代码定义；文件化（SKILL.md）是后续切片的事。
 * 注意：本模块不被现有代码 import（未接线），删目录即回滚。
 */

import { createHash } from "node:crypto";
import type { SkillDefinition } from "./types.js";

export interface SkillRegistry {
  /** 非法（空名/空白名/空描述）或重复注册时抛错。 */
  register(def: SkillDefinition): void;
  get(name: string): SkillDefinition | undefined;
  /** 按注册顺序返回；返回拷贝，外部修改不影响注册表。 */
  list(): SkillDefinition[];
  /** 空表返回 ""；否则返回 header + 逐行 `- name: description`。 */
  buildManifestSection(): string;
  /**
   * 常驻块：只渲染 `load === "system"` 的定义（按 name ASCII 序，位置固定利于缓存）。
   * 无系统 Skill 时返回 ""（调用方拼装时不输出空段落，保默认态字节零漂移）。
   */
  buildAlwaysSection(): string;
}

const MANIFEST_HEADER = "可用 Skill（需要时调用 activate_skill）：";

/** 常驻块 header（逐字锁定：改一个字即改 Run1 system 字节，见 S4 零漂移红线）。 */
const ALWAYS_SECTION_HEADER = "## 常驻要求（每次生效）";

/** 渲染用：换行会破坏 `- name: description` 单行格式，压成空格。 */
function sanitizeLine(value: string): string {
  return value.replace(/\r?\n/g, " ");
}

/** 存入/取出注册表时做浅拷贝，外部修改不影响注册表（接口注释的承诺）。 */
function copyDef(def: SkillDefinition): SkillDefinition {
  return {
    manifest: { ...def.manifest },
    instructions: def.instructions,
    // M4：source 是顶层 provenance，缺省不写键（保持旧 TS 常量形状不变）
    ...(def.source === undefined ? {} : { source: def.source }),
    // M11-D1：toolGroups 必须同样补拷——漏拷的后果是"注册后取回丢字段 ⇒ 装配静默变零工具"
    // （batch/learning 瘫痪且不抛错）。缺省不写键，保持旧 TS 常量形状不变。
    ...(def.toolGroups === undefined ? {} : { toolGroups: [...def.toolGroups] }),
    // Skill 重构：load 同样补拷——漏拷则取回恒为缺席（= on-demand），系统 Skill 会被误当按需。
    ...(def.load === undefined ? {} : { load: def.load }),
  };
}

/**
 * 常驻块纯渲染（S5）：唯一格式化点。输入定义表（混集亦可，本函数再滤一次 system），
 * 按 name ASCII 序排，空 ⇒ ""（调用方拼装时不输出空段落，保默认态字节零漂移）。
 * registry 方法与 agent-flow 直调共用，杜绝第二份格式化器。
 */
export function renderAlwaysSection(definitions: readonly SkillDefinition[]): string {
  const systems = [...definitions]
    .filter((d) => (d.load ?? "on-demand") === "system")
    .sort((a, b) => (a.manifest.name < b.manifest.name ? -1 : a.manifest.name > b.manifest.name ? 1 : 0));
  if (systems.length === 0) return "";
  const blocks = systems.map((d) => `### ${d.manifest.name}\n${d.instructions}`);
  return `${ALWAYS_SECTION_HEADER}\n${blocks.join("\n\n")}`;
}

export function createSkillRegistry(): SkillRegistry {
  const defs = new Map<string, SkillDefinition>();
  // M2 digest 门控：内容不变则复用上次字符串（省重拼，输出字节与改前逐字相同）。
  // 独立 createHash（不复用 M1 hashAssembly：地基层不反向依赖观测层）；缓存是闭包
  // 变量，per-turn 新建实例天然失效，`register` 只增不改故「digest 相等 ⇒ 段相等」。
  let lastDigest: string | null = null;
  let lastSection = "";
  return {
    register(def: SkillDefinition): void {
      const rawName: unknown = def?.manifest?.name;
      if (typeof rawName !== "string" || rawName.trim().length === 0) {
        throw new Error("skills: register requires a non-empty manifest.name");
      }
      if (rawName !== rawName.trim()) {
        throw new Error(
          `skills: register requires manifest.name without leading/trailing whitespace, got "${rawName}"`,
        );
      }
      const name = rawName;
      const rawDescription: unknown = def.manifest.description;
      if (typeof rawDescription !== "string" || rawDescription.trim().length === 0) {
        throw new Error(`skills: register requires a non-empty description for skill "${name}"`);
      }
      if (defs.has(name)) {
        throw new Error(`skills: duplicate skill "${name}"`);
      }
      defs.set(name, copyDef(def));
    },
    get(name: string): SkillDefinition | undefined {
      const found = defs.get(name);
      return found === undefined ? undefined : copyDef(found);
    },
    list(): SkillDefinition[] {
      return [...defs.values()].map(copyDef);
    },
    buildManifestSection(): string {
      // 规范输入：逐 Skill `JSON.stringify([name, description])` 再以 \n 连接。
      // quoting 让描述里的换行/分隔符不产生边界歧义（digest 用原值，渲染仍走 sanitizeLine）。
      const canonical = [...defs.values()]
        .map((d) => JSON.stringify([d.manifest.name, d.manifest.description]))
        .join("\n");
      const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
      if (lastDigest === digest) return lastSection;
      const section = defs.size === 0
        ? ""
        : `${MANIFEST_HEADER}\n${[...defs.values()].map(
            (d) => `- ${sanitizeLine(d.manifest.name)}: ${sanitizeLine(d.manifest.description)}`,
          ).join("\n")}`;
      lastDigest = digest;
      lastSection = section;
      return section;
    },
    buildAlwaysSection(): string {
      // 无 digest 缓存：每 turn 只拼一次，量小；复用 manifest 的缓存键反而要处理两段联动失效。
      return renderAlwaysSection([...defs.values()]);
    },
  };
}
