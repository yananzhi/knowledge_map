import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";

// ---------------------------------------------------------------------------
// M10：用户 Skill 管理（列表 / 读 / 新建 / 覆盖 / 删除）
// 契约见 docs/全面skill化/5. 基础设施plan_2/M10-用户Skill管理详细设计.md §2.2。
// 双模式：两端都走 HttpTransport（desktop baseUrl 指向后端，server 同源相对路径）。
// ---------------------------------------------------------------------------

export type SkillSource = "ts-builtin" | "project-file" | "user-file";

/** 加载方式（与后端 SkillLoadKind 同构）：system=常驻，on-demand=按需。 */
export type SkillLoadKind = "system" | "on-demand";

/** 列表项（与后端 SkillsService.SkillListEntry 同构）。 */
export interface SkillListEntry {
  /** Skill ID（= 磁盘目录名 = frontmatter `name`）；模型侧与 API 路径都用它。 */
  name: string;
  /**
   * 展示名（frontmatter `title`；缺席回落 `name`，后端已解析，**恒非空**）。
   * 用户可编辑、可中文；与 `name` 的映射见后端 `skill-id.ts`。
   */
  title: string;
  description: string;
  version: number;
  source: SkillSource;
  kind: SkillLoadKind;
  rank: number;
  effective: boolean;
  /** 停用时恒为 "disabled"（UI 据此渲染，不展示后端其它 reason 原文之外的文案）。 */
  reason: string | null;
  effectiveSource: SkillSource | null;
  instructionsChars: number;
  filePath: string | null;
  oversized: boolean;
}

/** 系统用量（与后端 SkillSystemUsage 同构；用量条唯一数据源）。 */
export interface SkillSystemUsage {
  count: number;
  countCap: number;
  chars: number;
  warnChars: number;
}

export interface SkillListResult {
  skills: SkillListEntry[];
  superseded: Array<{ name: string; winnerSource: SkillSource; loserSource: SkillSource }>;
  userRootMissing: boolean;
  systemUsage: SkillSystemUsage;
  /** 系统侧最后变更（ISO；无系统项且未动过开关为 null）。 */
  systemLastChanged: string | null;
}

export interface SkillDetail extends SkillListEntry {
  raw: string;
  instructions: string;
}

/** 草稿审核结论（与后端 SkillReviewResult 同构；S16 R7）。 */
export interface SkillReviewConflict {
  a: string;
  b: string;
  topic: string;
  why: string;
  suggestion: string;
}

export interface SkillReviewAmbiguity {
  userTerm: string;
  candidates: string[];
  clarifyingQuestion: string;
}

export interface SkillReviewUnexecutable {
  ref: string;
  reason: string;
  rewrite: string;
}

export interface SkillReviewResult {
  conflicts: SkillReviewConflict[];
  ambiguities: SkillReviewAmbiguity[];
  unexecutable: SkillReviewUnexecutable[];
  surfaces: string[];
  error?: string;
  conceptsVersion: number;
}

/** 有没有拦保存的发现（与后端工具门同口径：冲突 + 做不到；歧义/影响面只展示）。 */
export function hasBlockingFindings(result: SkillReviewResult): boolean {
  return !result.error && (result.conflicts.length > 0 || result.unexecutable.length > 0);
}

/** 服务层判别式错误码 → 前端文案分流用。 */
export interface SkillsApiErrorBody {
  error: string;
  code?: string;
}

/** 带状态码与后端 error 文案的错误（UI 需要区分 400/403/404/409）。 */
export class SkillsApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(status: number, message: string, code: string | null) {
    super(message);
    this.name = "SkillsApiError";
    this.status = status;
    this.code = code;
  }
}

function skillUrl(userId: string, name?: string): string {
  const base = `/api/skills/${encodeURIComponent(userId)}`;
  return name === undefined ? base : `${base}/${encodeURIComponent(name)}`;
}

/** transport 失败时抛的是 `Error("Request failed: <status> <text>")`（http-transport.ts:47）。
 *  这里把它还原成带状态码的错误，便于 UI 分流（409 → 内置重名引导等）。 */
function toApiError(err: unknown): SkillsApiError {
  if (err instanceof SkillsApiError) return err;
  const message = err instanceof Error ? err.message : String(err);
  const match = /Request failed:\s*(\d{3})\s*([\s\S]*)/.exec(message);
  if (!match) return new SkillsApiError(0, message, null);
  const status = Number(match[1]);
  let body = match[2] ?? "";
  let code: string | null = null;
  try {
    const parsed = JSON.parse(body) as SkillsApiErrorBody;
    if (typeof parsed.error === "string") body = parsed.error;
    if (typeof parsed.code === "string") code = parsed.code;
  } catch {
    /* 非 JSON 错误体：保留原文 */
  }
  return new SkillsApiError(status, body.trim() || message, code);
}

async function request<T>(
  transport: Transport,
  channel: string,
  payload: Record<string, unknown>,
): Promise<T> {
  try {
    return (await transport.request(channel, payload)) as T;
  } catch (err) {
    throw toApiError(err);
  }
}

/** GET /api/skills/:userId */
export async function apiListSkills(
  userId: string,
  transport: Transport = defaultTransport(),
): Promise<SkillListResult> {
  return request<SkillListResult>(transport, "skills:list", {
    _url: skillUrl(userId),
    userId,
  });
}

/** GET /api/skills/:userId/:name（可选 source） */
export async function apiReadSkill(
  userId: string,
  name: string,
  source: SkillSource | undefined = undefined,
  transport: Transport = defaultTransport(),
): Promise<SkillDetail> {
  return request<SkillDetail>(transport, "skills:read", {
    _url: source === undefined ? skillUrl(userId, name) : `${skillUrl(userId, name)}?source=${source}`,
    userId,
    name,
  });
}

/**
 * POST /api/skills/:userId（新建）。
 *
 * 只送**展示名**（`title`，任意字符）——Skill ID 由服务端从它推导并盖章进 frontmatter `name`，
 * 前端拿不到也不需要 kebab 规则。返回的 detail 里带生成好的 `name`(ID) 与 `title`。
 */
export async function apiCreateSkill(
  userId: string,
  input: { title: string; raw: string },
  transport: Transport = defaultTransport(),
): Promise<SkillDetail> {
  return request<SkillDetail>(transport, "skills:create", {
    _url: skillUrl(userId),
    _method: "POST",
    userId,
    title: input.title,
    raw: input.raw,
  });
}

/** PUT /api/skills/:userId/:name（覆盖写）。`:name` 是 Skill ID，不可改；`title` 可自由改。 */
export async function apiWriteSkill(
  userId: string,
  name: string,
  raw: string,
  transport: Transport = defaultTransport(),
): Promise<SkillDetail> {
  return request<SkillDetail>(transport, "skills:write", {
    _url: skillUrl(userId, name),
    _method: "PUT",
    userId,
    name,
    raw,
  });
}

/** DELETE /api/skills/:userId/:name */
export async function apiDeleteSkill(
  userId: string,
  name: string,
  transport: Transport = defaultTransport(),
): Promise<{ name: string }> {
  return request<{ name: string }>(transport, "skills:delete", {
    _url: skillUrl(userId, name),
    _method: "DELETE",
    userId,
    name,
  });
}

/** POST /api/skills/:userId/review（S16 R7：审核草稿，保存链路与"检查"按钮共用）。 */
export async function apiReviewSkill(
  userId: string,
  draft: { kind: SkillLoadKind; title: string; description?: string; instructions: string },
  transport: Transport = defaultTransport(),
): Promise<SkillReviewResult> {
  return request<SkillReviewResult>(transport, "skills:review", {
    _url: `${skillUrl(userId)}/review`,
    _method: "POST",
    userId,
    kind: draft.kind,
    title: draft.title,
    ...(draft.description === undefined ? {} : { description: draft.description }),
    instructions: draft.instructions,
  });
}

/** PATCH /api/skills/:userId/:name/enabled（S6：启用/停用，只写状态文件，下一句话生效）。 */
export async function apiSetSkillEnabled(
  userId: string,
  name: string,
  enabled: boolean,
  transport: Transport = defaultTransport(),
): Promise<{ name: string; enabled: boolean }> {
  return request<{ name: string; enabled: boolean }>(transport, "skills:setEnabled", {
    _url: `${skillUrl(userId, name)}/enabled`,
    _method: "PATCH",
    userId,
    name,
    enabled,
  });
}
