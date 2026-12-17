import {
  ShareExportPreviewSchema,
  type AdvanceAction,
  type LearningPlan,
  type LearningPlanStatus,
  type LearningPlanSummary,
  type PlanNext,
  type ShareExportPreview,
} from "@knowledge-world/shared";
import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";

// ---------------------------------------------------------------------------
// Learning plans (09 增量 6, docs/profile/05-前端设计.md §4)
// ---------------------------------------------------------------------------

export interface ListLearningPlansParams {
  /** 缺省返回进行中（probing/planning/active/paused）；显式传入则按给定状态过滤 */
  status?: LearningPlanStatus[];
}

/** GET 进行中计划列表摘要 */
export async function apiListLearningPlans(
  userId: string,
  params: ListLearningPlansParams = {},
  transport: Transport = defaultTransport(),
): Promise<LearningPlanSummary[]> {
  const qs = params.status?.length ? `?status=${params.status.join(",")}` : "";
  return transport.request("learningPlan:list", {
    _url: `/api/learning-plans/${userId}${qs}`,
    userId,
    ...(params.status?.length ? { status: params.status } : {}),
  }) as Promise<LearningPlanSummary[]>;
}

/** GET 指定计划详情（未命中抛错，由调用方处理） */
export async function apiGetLearningPlan(
  userId: string,
  planId: string,
  transport: Transport = defaultTransport(),
): Promise<LearningPlan> {
  return transport.request("learningPlan:get", {
    _url: `/api/learning-plans/${userId}/${planId}`,
    userId,
    planId,
  }) as Promise<LearningPlan>;
}

export interface AdvancePlanResult {
  plan: LearningPlan;
  next: PlanNext | null;
}

/** POST 手动推进计划（action 语义见 shared AdvanceActionSchema） */
export async function apiAdvanceLearningPlan(
  userId: string,
  planId: string,
  action: AdvanceAction,
  transport: Transport = defaultTransport(),
): Promise<AdvancePlanResult> {
  return transport.request("learningPlan:advance", {
    _url: `/api/learning-plans/${userId}/${planId}/advance`,
    _method: "POST",
    userId,
    planId,
    action,
  }) as Promise<AdvancePlanResult>;
}

/**
 * 导出学习计划（`withPages` 为 true 时含计划内页面），返回实际文件名/降级说明/死链数。
 *
 * 通道名复用 `share:exportSubtree`，**不是笔误**：HTTP 传输层只认 `params._url`
 * （`http-transport.ts` 的 `channelToHttpRequest` 忽略 channel 名），复用既有白名单通道
 * 可让传输层零改动；新起通道名会让 `transport.test.ts` 的双向白名单断言变红（设计 §6 C6）。
 *
 * 单真相：`withPages` 只编码进 `_url` 的 `with_pages=0/1`（后端唯一认的就是它，
 * 非法值直接 400）；params 里不再附带布尔原值——双重表示曾让 HTTP 与 IPC 各读一套。
 */
export interface ExportPlanResult {
  blob: Blob;
  /** 服务端实际文件名（Content-Disposition）；缺省时调用方按请求参数拼 */
  filename?: string;
  /** 降级说明（X-Export-Note），无降级时为 null */
  note: string | null;
  /** 死链数（X-Dead-Links），未知时为 0 */
  deadLinks: number;
}

export async function apiExportLearningPlan(
  userId: string,
  planId: string,
  withPages: boolean,
  transport: Transport = defaultTransport(),
  expectedDigest?: string,
): Promise<ExportPlanResult> {
  const query = new URLSearchParams();
  query.set("with_pages", withPages ? "1" : "0");
  if (expectedDigest) query.set("expected_digest", expectedDigest);
  const params = {
    _url: `/api/share/${userId}/export-plan/${encodeURIComponent(planId)}?${query.toString()}`,
    userId,
    planId,
  };
  if (transport.requestBlobEx) {
    const res = await transport.requestBlobEx("share:exportSubtree", params);
    return {
      blob: res.blob,
      ...(res.filename ? { filename: res.filename } : {}),
      note: res.note ?? null,
      deadLinks: res.deadLinks ?? 0,
    };
  }
  if (!transport.requestBlob) {
    throw new Error("transport does not support binary requests (requestBlob)");
  }
  return { blob: await transport.requestBlob("share:exportSubtree", params), note: null, deadLinks: 0 };
}

export async function apiPreviewLearningPlanExport(
  userId: string,
  planId: string,
  withPages: boolean,
  transport: Transport = defaultTransport(),
): Promise<ShareExportPreview> {
  const raw = await transport.request("share:exportPlanPreview", {
    _url: `/api/share/${userId}/export-plan-preview/${encodeURIComponent(planId)}?with_pages=${withPages ? 1 : 0}`,
    userId,
    planId,
  });
  return ShareExportPreviewSchema.parse(raw);
}
