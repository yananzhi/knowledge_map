/**
 * Skill 文件源 loader（M3 单根 + M4 多根/rank/来源标记，地基层）。
 *
 * 设计：docs/全面skill化/4. 基础设施详细设计/M3-文件源loader详细设计.md、M4-用户目录rank详细设计.md。
 * 约束：解析失败 warn 跳过（fail-open）；文件**永不覆盖内置三 Skill**；同 rank 异义抛错。
 * 零第三方依赖（手写 YAML 子集，见 parseFrontmatterSubset 注释）。
 *
 * 注意：`skills/**` fixture（backend 包根，src 外）随代码入库，只用于"文件解析结果 == TS 常量"的等价单测；
 * 生产接线（多根注入）在 agent-flow 的 run1 registry 新建点，见 M4 §3。
 */

import fse from "fs-extra";
import path from "node:path";
import { createSkillRegistry, type SkillRegistry } from "./loader.js";
import type { SkillDefinition, SkillLoadKind, SkillSource } from "./types.js";

/** kebab-case（借对标正则原文）：小写字母/数字分段、`-` 连接、不允许空段。 */
// M10-F4：导出供服务层复用**同一份**判定（不导出的代价是服务层手抄第二份正则 ⇒ 必然漂移）。
export const KEBAB_CASE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SKILL_FILE_NAME = "SKILL.md";
const DEFAULT_SKILL_VERSION = 1;

/**
 * SKILL.md 单文件体积上限（M10-F10，读取侧）：超过即 skip + warn，不读进内存。
 * 理由：SKILL.md 是提示词字节，会被注入 system（run1 manifest description / runN instructions 全文）。
 * 写入侧（skills-service）是硬拒 400；本处是**第二道**，把"绕过 UI 直接拷进来的巨型文件"
 * 的最坏后果从"吃掉上下文/回复截断"降级为"该 Skill 不生效 + 一条可 grep 的 warn"。
 */
export const SKILL_MD_MAX_BYTES = 64 * 1024;

/** rank：**数值越小越赢**（对标机制反向使用——对标项目赢，我们用户赢，系 plan §6 要求）。 */
export const TS_BUILTIN_RANK = 0;
export const USER_FILE_RANK = 100;
export const PROJECT_FILE_RANK = 200;

export const SKIP_MISSING_FRONTMATTER = "missing YAML frontmatter";
export const SKIP_INVALID_FRONTMATTER = "invalid YAML frontmatter";
export const SKIP_REQUIRES_NAME_AND_DESCRIPTION = "frontmatter requires name and description";
export const SKIP_EMPTY_INSTRUCTIONS = "empty instructions";
/** M10-F10：文件体积超限（读取侧 skip 的 reason 前缀，形如 `oversized: 70000 bytes exceeds 65536`）。 */
export const SKIP_OVERSIZED = "oversized";

/** 注册来源；缺席（旧 TS 常量）按 ts-builtin，不写回不迁移。 */
export function sourceOf(def: SkillDefinition): SkillSource {
  return def.source ?? "ts-builtin";
}

export interface RegisterFromDirectoryOptions {
  /** 缺省新建；M4 多根复用同一实例的预留点。 */
  registry?: SkillRegistry;
  /** 缺省 console.warn；单测注入捕获。 */
  onWarn?: (message: string) => void;
  /** 停用名集合（S4）：命中静默跳过，不记 skipped、不 warn（用户意图，非故障）。 */
  exclude?: ReadonlySet<string>;
}

/** `skipped` 是 warn 的机器可断言形态（reason 即 warn 尾巴），两者同源。 */
export interface SkippedSkillFile {
  readonly file: string;
  readonly reason: string;
}

export interface RegisterFromDirectoryResult {
  /** 扫描后 registry 中由本目录提供的 Skill 名（同名同义重复扫描也计入）；ASCII 序，与注册顺序一致。 */
  readonly registered: readonly string[];
  readonly skipped: readonly SkippedSkillFile[];
  /** load=system 的赢家定义（S4：永不进 registry，按槽位序）。 */
  readonly always: readonly SkillDefinition[];
}

export type ParseSkillMarkdownResult =
  | { readonly definition: SkillDefinition }
  | { readonly skipped: string };

// ---------------------------------------------------------------------------
// M4：多根 + rank
// ---------------------------------------------------------------------------

export interface SkillRoot {
  readonly dir: string;
  /** 注册侧注入，不读文件（防伪造）：文件里写 source 字段无效（未知字段被忽略）。 */
  readonly source: Extract<SkillSource, "project-file" | "user-file">;
  /** 缺席按数组序隐式递增（先到的根数值小 ⇒ 同值平手时先到者赢）；数值越小越赢。 */
  readonly rank?: number;
}

export interface SupersededRecord {
  readonly name: string;
  readonly winnerSource: SkillSource;
  readonly loserSource: SkillSource;
}

export interface RegisterFromDirectoriesOptions {
  registry?: SkillRegistry;
  onWarn?: (message: string) => void;
  /** 停用名集合（S4）：命中静默跳过（裁决前剔除：停用项不得参与 supersede/异义判定），不记 skipped、不 warn。 */
  exclude?: ReadonlySet<string>;
}

export interface RegisterFromDirectoriesResult {
  /** 赢家名表（最终顺序，与 `registry.list()` 名序一致；不含常驻与停用）。 */
  readonly registered: readonly string[];
  readonly skipped: readonly SkippedSkillFile[];
  readonly superseded: readonly SupersededRecord[];
  /** load=system 的赢家定义（S4：裁决后分流，永不进 registry，按槽位序）。 */
  readonly always: readonly SkillDefinition[];
}

interface Candidate {
  readonly name: string;
  readonly def: SkillDefinition;
  readonly source: SkillSource;
  readonly rank: number;
  readonly file: string;
}

/**
 * 多根注册（precedence 收在一个函数里，调用方只调一次）。
 *
 * 裁决（M4 §2.2）：rank 小赢 → root 序小赢 → 根内路径序小赢；
 *  · 低/高 rank 三字段一致 → 高赢且记 `superseded`（无可见差，不抛）；
 *  · 低/高 rank 三字段不一致 → 高赢，低进 `skipped` + warn（不抛）；
 *  · 同 rank 不一致 → 抛错；同 rank 一致 → 幂等跳过；
 *  · 文件 vs **在席内置**（sourceOf === ts-builtin）→ 永不覆盖：不一致则 `skipped` + warn，
 *    一致则幂等跳过（§9 安全红线 + 归档「解释决定 1」，防 dev fixture 每 turn 刷 warn）。
 * S4：停用（`exclude`）在裁决前静默剔除；`load=system` 赢家在裁决后分流进 `always`（永不进 registry）。
 */
export function registerFromDirectories(
  roots: readonly SkillRoot[],
  options: RegisterFromDirectoriesOptions = {},
): RegisterFromDirectoriesResult {
  const warn = options.onWarn ?? ((message: string) => console.warn(message));
  const registry = options.registry ?? createSkillRegistry();
  const skipped: SkippedSkillFile[] = [];
  const superseded: SupersededRecord[] = [];

  // 1) 逐根扫描（ASCII 路径序 = 注册序；坏文件当场 skip，绝不抛）
  const candidates: Candidate[] = [];
  roots.forEach((root, rootOrder) => {
    const rank = root.rank ?? rootOrder;
    const scan = scanSkillDirectory(root.dir);
    if (scan.missing) {
      const reason = `root missing or unreadable: ${root.dir}`;
      skipped.push({ file: root.dir, reason });
      warn(`skill file-source: ${reason}`);
      return;
    }
    scan.entries.forEach((entry) => {
      if ("reason" in entry) {
        skipped.push({ file: entry.file, reason: entry.reason });
        warn(`skill file-source: skipped ${entry.file}: ${entry.reason}`);
        return;
      }
      const parsed = parseSkillMarkdown(entry.raw, entry.file);
      if ("skipped" in parsed) {
        skipped.push({ file: entry.file, reason: parsed.skipped });
        warn(`skill file-source: skipped ${entry.file}: ${parsed.skipped}`);
        return;
      }
      // S4 停用：裁决前静默剔除（停用 = 不存在：不抢槽位、不触发异义、不留痕）。
      if (options.exclude?.has(parsed.definition.manifest.name)) return;
      candidates.push({
        name: parsed.definition.manifest.name,
        def: { ...parsed.definition, source: root.source },
        source: root.source,
        rank,
        file: entry.file,
      });
    });
  });

  // 2) 同名裁决（winners 是函数局部 Map，禁模块级缓存——跨 turn 隔离靠它）
  //    rank 不同 → 数值小者赢（低 rank 记 superseded，内容不一致才额外 warn）；
  //    rank 相同 → 同值幂等（先到者保留）、异义抛错（无法用 rank 裁决 ⇒ 大声拒绝，绝不静默挑一个）。
  const winners = new Map<string, Candidate>();
  for (const candidate of candidates) {
    const held = winners.get(candidate.name);
    if (held === undefined) {
      winners.set(candidate.name, candidate);
      continue;
    }
    if (held.rank !== candidate.rank) {
      if (held.rank < candidate.rank) {
        supersede(candidate, held);
      } else {
        winners.set(candidate.name, candidate);
        supersede(held, candidate);
      }
      continue;
    }
    if (sameDefinition(held.def, candidate.def)) continue; // 同 rank 同值：幂等
    throw new Error(
      `skill file-source: registry 中已存在异义 Skill "${candidate.name}"（定义不一致），拒绝静默沿用`,
    );
  }

  // 3) 与在席定义对账：内置保护 + 幂等 + 异义拒绝
  for (const [name, winner] of [...winners]) {
    const existing = registry.get(name);
    if (existing === undefined) continue;
    if (sameDefinition(existing, winner.def)) {
      winners.delete(name); // 幂等跳过（含"文件与内置同值"：见 §9 安全红线解释决定）
      continue;
    }
    if (sourceOf(existing) === "ts-builtin") {
      winners.delete(name);
      const reason = `protected builtin skill "${name}"`;
      skipped.push({ file: winner.file, reason });
      warn(`skill file-source: skipped ${winner.file}: ${reason}`);
      continue;
    }
    throw new Error(
      `skill file-source: registry 中已存在异义 Skill "${name}"（定义不一致），拒绝静默沿用`,
    );
  }

  // 4) 按槽位序重放：候选首次出现序 = 根序 × 根内路径序 ⇒ 项目新名在内置后、用户新名在项目后，
  //    同名被高 rank 覆盖时槽位不动（行位不动 = 原位替换，registry 无 update 接口的替代实现）。
  const slots: string[] = [];
  const slotted = new Set<string>();
  for (const candidate of candidates) {
    if (slotted.has(candidate.name)) continue;
    slotted.add(candidate.name);
    slots.push(candidate.name);
  }
  // S4 常驻分流：裁决（含 rank/supersede/异义/内置保护）走统一路径，分流只发生在最后一步——
  // 赢家按 load 一分为二：on-demand 进 registry，system 进 always（永不进 registry ⇒ 无 manifest 行、不可激活）。
  const always: SkillDefinition[] = [];
  for (const name of slots) {
    const winner = winners.get(name);
    if (winner === undefined) continue; // 幂等/内置保护跳过
    if ((winner.def.load ?? "on-demand") === "system") {
      always.push(winner.def);
      continue;
    }
    registry.register(winner.def);
  }

  return {
    registered: registry.list().map((d) => d.manifest.name),
    skipped,
    superseded,
    always,
  };

  function supersede(loser: Candidate, winner: Candidate): void {
    superseded.push({ name: loser.name, winnerSource: winner.source, loserSource: loser.source });
    if (sameDefinition(loser.def, winner.def)) return; // 同值被覆盖：无可见差，只记 superseded
    const reason = `superseded by higher-rank skill "${loser.name}" from ${winner.source}`;
    skipped.push({ file: loser.file, reason });
    warn(`skill file-source: skipped ${loser.file}: ${reason}`);
  }
}

/** M3 单根 API：退为多根薄包装（同名异义语义由 registerFromDirectories 统一裁决）。 */
export function registerFromDirectory(
  dir: string,
  options: RegisterFromDirectoryOptions = {},
): RegisterFromDirectoryResult {
  const result = registerFromDirectories([{ dir, source: "project-file" }], options);
  return { registered: result.registered, skipped: result.skipped, always: result.always };
}

/**
 * warn 过滤器（O3）：为**常态缺席**的根降噪，保留首次完整路径作为诊断。
 *
 * 背景：M4 §0 写明「用户 `skills` 子目录缺席是常态」（用户不建就没有），而项目根缺席是真故障。
 * 接线处每 turn 重读文件源，直通 `onWarn` 会让 DEV 每 turn 多一条无诊断价值的 warn。
 * 语义：只对 `filteredRoot` 自己的 `root missing or unreadable` 放行**首次**（每进程每根一次），
 * 其余 warn（含项目根缺席、坏文件 skipped、protected builtin）一律原样放行。
 * 过滤器不改变 `registerFromDirectories` 的返回值 —— `skipped` 里照样保留缺席条目（信息不丢，只是不刷日志）。
 */
export function createMissingRootWarnFilter(filteredRoot: string): (message: string) => boolean {
  const suppressed = `skill file-source: root missing or unreadable: ${filteredRoot}`;
  let announced = false;
  return (message) => {
    if (message !== suppressed) return true;
    if (announced) return false;
    announced = true;
    return true;
  };
}

/**
 * 解析 `SKILL.md`：`---` 前 matter（必含非空 name + description；version 可选默认 1）+ 正文指令。
 *
 * `sourceLabel` 是调用方诊断标签（registerFromDirectories 传文件路径）；解析器自身不改写 reason，
 * 调用方在 warn 里拼 file，故本参数当前不被消费——保留是为了调用点自文档化与 M5 复用。
 */
export function parseSkillMarkdown(raw: string, sourceLabel?: string): ParseSkillMarkdownResult {
  void sourceLabel;
  const match = FRONTMATTER.exec(raw);
  if (!match) return { skipped: SKIP_MISSING_FRONTMATTER };

  const fields = parseFrontmatterSubset(match[1]);
  if (fields === null) return { skipped: SKIP_INVALID_FRONTMATTER };

  const name = fields.name;
  // `load` 可选：缺席 = on-demand（老文件零迁移）；非法值整文件 invalid（fail-loud，不猜）。
  const rawLoad = fields.load;
  let load: SkillLoadKind = "on-demand";
  if (rawLoad !== undefined) {
    if (rawLoad !== "system" && rawLoad !== "on-demand") {
      return { skipped: `invalid load "${rawLoad}"` };
    }
    load = rawLoad;
  }
  // description 仅按需必填；系统 Skill 不进清单，允许省略（存 ""）。
  const description = fields.description ?? "";
  if (!isNonEmptyString(name)) {
    return { skipped: SKIP_REQUIRES_NAME_AND_DESCRIPTION };
  }
  if (load === "on-demand" && !isNonEmptyString(description)) {
    return { skipped: SKIP_REQUIRES_NAME_AND_DESCRIPTION };
  }
  if (!KEBAB_CASE_NAME.test(name)) return { skipped: `invalid skill name "${name}"` };

  const rawVersion = fields.version;
  let version = DEFAULT_SKILL_VERSION;
  if (rawVersion !== undefined) {
    if (!/^[0-9]+$/.test(rawVersion) || Number(rawVersion) <= 0) {
      return { skipped: `invalid version "${rawVersion}"` };
    }
    version = Number(rawVersion);
  }

  // `title` 可选：展示名，任意字符（中文/空格都行），**不校验格式**。
  // 空白视为缺席 ⇒ `skillDisplayName` 回落 `name`（向后兼容：拆分前的老文件没有这行）。
  const rawTitle = fields.title;
  const title = isNonEmptyString(rawTitle) ? rawTitle.trim() : undefined;

  // 正文取 closing `---` 后全部字节：不重排、不折叠，只剥 BOM + 两端 trim（非空校验）。
  const instructions = stripBom(raw.slice(match[0].length)).trim();
  if (instructions.length === 0) return { skipped: SKIP_EMPTY_INSTRUCTIONS };

  return {
    definition: {
      manifest: title === undefined
        ? { name, description, version }
        : { name, title, description, version },
      instructions,
      load,
    },
  };
}

/**
 * 把 Skill ID 盖章进 frontmatter 的 `name:` 行（服务端生成 ID 后调用）。
 *
 * 语义：已有 `name:` 行 → **只替换该行的值**；没有 → 在开头的 `---` 后插一行。
 * frontmatter 里的其它字段与正文**逐字节不动**（不做 YAML 序列化，故不存在重排/丢字段风险）。
 * 没有 frontmatter（或没闭合）→ 原样返回，交给 `parseSkillMarkdown` 报 invalid。
 *
 * 为什么需要它：新建时前端只知道展示名（可能纯中文），合法 ID 由服务端推导；
 * 于是「写 ID」这一步只能发生在服务端，而不是让前端拼一个假 ID 再被改写。
 */
export function withSkillId(raw: string, id: string): string {
  const match = FRONTMATTER.exec(raw);
  if (!match) return raw;
  const lines = match[1].split(/\r?\n/);
  const idx = lines.findIndex((line) => /^\s*name\s*:/.test(line));
  if (idx >= 0) lines[idx] = `name: ${id}`;
  else lines.unshift(`name: ${id}`);
  return `---\n${lines.join("\n")}\n---\n${raw.slice(match[0].length)}`;
}

// ---------------------------------------------------------------------------
// 内部：目录扫描 + frontmatter 切分 + 极简 YAML 子集（零依赖）
// ---------------------------------------------------------------------------

type ScanEntry =
  | { readonly file: string; readonly raw: string }
  | { readonly file: string; readonly reason: string };

/**
 * 扫描 `dir` 紧下一层子目录里的 `SKILL.md`（ASCII 路径序）。
 * 与对标的**有意差异**：根散 `*.md` 一律忽略；无 `SKILL.md` 的子目录静默跳过；符号链接跟随、失败即跳过。
 * `missing=true` 表示根缺席/不可读（调用方 fail-open：warn + 空集，不抛）。
 */
function scanSkillDirectory(dir: string): {
  readonly entries: readonly ScanEntry[];
  readonly missing: boolean;
} {
  let names: string[];
  try {
    names = fse.readdirSync(dir);
  } catch {
    return { entries: [], missing: true };
  }

  const entries: ScanEntry[] = [];
  for (const name of names.filter((n) => !n.startsWith(".")).sort()) {
    const subdir = path.join(dir, name);
    if (!isDirectory(subdir)) continue;
    const file = path.join(subdir, SKILL_FILE_NAME);
    if (!fse.pathExistsSync(file)) continue;
    // M10-F10：体积闸先于读取（不把巨型文件读进内存）。statSync 失败按不可读处理。
    let size: number;
    try {
      size = fse.statSync(file).size;
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      entries.push({ file, reason: `unreadable: ${String(code)}` });
      continue;
    }
    if (size > SKILL_MD_MAX_BYTES) {
      entries.push({ file, reason: `${SKIP_OVERSIZED}: ${size} bytes exceeds ${SKILL_MD_MAX_BYTES}` });
      continue;
    }
    try {
      entries.push({ file, raw: fse.readFileSync(file, "utf8") });
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      entries.push({ file, reason: `unreadable: ${String(code)}` });
    }
  }
  return { entries, missing: false };
}

/** 首行 `---`（容 BOM/行尾空白/CRLF），closing `---` 独立成行；正文是其后的全部字节。 */
const FRONTMATTER = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/**
 * 极简 YAML 子集：只支持 `key: 单行标量`（裸标量 / 双引号 / 单引号）、`#` 注释行、空行。
 * 遇块标量（`|`/`>`）、flow 集合（`{`/`[`）、续行（无冒号）、重复键、未知转义 → 返回 null（整文件判 invalid）。
 * 被识别的字段集：`name` / `title` / `description` / `version`。M10 新增 `title`（展示名，任意字符，
 * 只进 UI 不进 manifest 渲染）；`name` 仍是 Skill ID。键名须是 ASCII 标识符，值不校验格式。
 * 无需引入 yaml 依赖；下游若需块标量再议。
 */
function parseFrontmatterSubset(text: string): Record<string, string> | null {
  const fields: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;

    const sep = line.indexOf(":");
    if (sep <= 0) return null;
    const key = line.slice(0, sep).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) return null;
    if (Object.prototype.hasOwnProperty.call(fields, key)) return null;

    const value = decodeScalar(line.slice(sep + 1).trim());
    if (value === null) return null;
    fields[key] = value;
  }
  return fields;
}

/** 解码单个标量；不支持/未闭合 → null。双引号值保留引号内原字节（仅解 `\\` 与 `\"`）。 */
function decodeScalar(raw: string): string | null {
  if (raw.startsWith("|") || raw.startsWith(">") || raw.startsWith("{") || raw.startsWith("[")) {
    return null;
  }
  if (raw.startsWith('"')) {
    if (raw.length < 2 || !raw.endsWith('"')) return null;
    const inner = raw.slice(1, -1);
    let out = "";
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch !== "\\") {
        out += ch;
        continue;
      }
      const next = inner[i + 1];
      if (next !== "\\" && next !== '"') return null;
      out += next;
      i++;
    }
    return out;
  }
  if (raw.startsWith("'")) {
    if (raw.length < 2 || !raw.endsWith("'")) return null;
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  return raw;
}

/** 覆盖裁决比对字段：与 `ensureRegisteredSkill` 完全一致（version/description/instructions/load），不含 source。缺席 load 按 on-demand（旧 TS 常量零迁移）。 */
function sameDefinition(a: SkillDefinition, b: SkillDefinition): boolean {
  return (
    a.manifest.version === b.manifest.version &&
    a.manifest.description === b.manifest.description &&
    a.instructions === b.instructions &&
    (a.load ?? "on-demand") === (b.load ?? "on-demand")
  );
}

function stripBom(value: string): string {
  return value.startsWith("\uFEFF") ? value.slice(1) : value;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isDirectory(target: string): boolean {
  try {
    return fse.statSync(target).isDirectory();
  } catch {
    return false;
  }
}
