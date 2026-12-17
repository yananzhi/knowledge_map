import type { UserProfile, Student } from "@knowledge-world/shared";
import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";

// ---------------------------------------------------------------------------
// Profile (v2.3, docs/profile/02-数据模型.md)
// ---------------------------------------------------------------------------

export interface GetProfileParams {
  /** 1 = L1 常驻摘要（student + 学科统计），2 = 加主题名，3 = 聚焦 topic 完整树 */
  depth?: 1 | 2 | 3;
  /** L3 聚焦学科（需 depth=3 才展开叶子） */
  subject?: string;
  /** L3 聚焦主题（需 depth=3） */
  topic?: string;
}

/** GET 读取画像（depth 投影控制 token） */
export async function apiGetProfile(
  userId: string,
  params: GetProfileParams = {},
  transport: Transport = defaultTransport(),
): Promise<Partial<UserProfile>> {
  const query = new URLSearchParams();
  if (params.depth !== undefined) query.set("depth", String(params.depth));
  if (params.subject) query.set("subject", params.subject);
  if (params.topic) query.set("topic", params.topic);
  const qs = query.toString();
  return transport.request("profile:read", {
    _url: `/api/profile/${userId}${qs ? `?${qs}` : ""}`,
    userId,
    ...params,
  }) as Promise<Partial<UserProfile>>;
}

/** PATCH 更新 student（用户可编辑字段；stats 等只读字段不进 patch） */
export async function apiPatchStudent(
  userId: string,
  patch: Partial<Student>,
  transport: Transport = defaultTransport(),
): Promise<Partial<UserProfile>> {
  return transport.request("profile:patchStudent", {
    _url: `/api/profile/${userId}/student`,
    _method: "PATCH",
    userId,
    ...patch,
  }) as Promise<Partial<UserProfile>>;
}

export interface SetOverrideParams {
  subject: string;
  path: string;
  mastery: "mastered" | "learning" | "weak";
  reason?: string;
  ttlSeconds?: number;
}

/** PUT 设置概念掌握度覆盖（弱覆盖，有有效期） */
export async function apiSetOverride(
  userId: string,
  params: SetOverrideParams,
  transport: Transport = defaultTransport(),
): Promise<Partial<UserProfile>> {
  return transport.request("profile:setOverride", {
    _url: `/api/profile/${userId}/override`,
    _method: "PUT",
    userId,
    subject: params.subject,
    path: params.path,
    mastery: params.mastery,
    ...(params.reason !== undefined ? { reason: params.reason } : {}),
    ...(params.ttlSeconds !== undefined ? { ttlSeconds: params.ttlSeconds } : {}),
  }) as Promise<Partial<UserProfile>>;
}

/** DELETE 清除覆盖，回派生值 */
export async function apiClearOverride(
  userId: string,
  subject: string,
  path: string,
  transport: Transport = defaultTransport(),
): Promise<Partial<UserProfile>> {
  return transport.request("profile:clearOverride", {
    _url: `/api/profile/${userId}/override`,
    _method: "DELETE",
    userId,
    subject,
    path,
  }) as Promise<Partial<UserProfile>>;
}
