/**
 * errors.ts — 地图范围的业务错误（可序列化 code + 人类可读 message）。
 *
 * 设计约束（plan/多知识地图/01-基础设施.md I02.1）：
 *   路由层只根据 code 映射 HTTP 状态，业务服务只抛本错误，不抛裸 Error。
 *   code 定义收敛在 shared/schemas/map-catalog.ts 的 `MapErrorCodeSchema`，
 *   前端与后端共用同一枚举，避免字符串漂移。
 */

import type { MapErrorCode } from "@knowledge-world/shared";

export class MapScopeError extends Error {
  readonly code: MapErrorCode;
  /** 诊断上下文（不进入用户可见文案）。 */
  readonly details: Readonly<Record<string, string | number | boolean | null>>;

  constructor(
    code: MapErrorCode,
    message: string,
    details: Readonly<Record<string, string | number | boolean | null>> = {},
  ) {
    super(message);
    this.name = "MapScopeError";
    this.code = code;
    this.details = details;
  }
}

/** `code → HTTP 状态` 的单一映射，供路由层复用。 */
export function httpStatusForMapError(code: MapErrorCode): number {
  switch (code) {
    case "MAP_NOT_FOUND":
    case "OPERATION_NOT_FOUND":
    case "PREVIEW_NOT_FOUND":
      return 404;
    case "PREVIEW_EXPIRED":
      return 410;
    case "MAP_ARCHIVED":
    case "MAP_RESTORING":
      return 409;
    case "MAP_NAME_CONFLICT":
    case "MAP_ID_CONFLICT":
    case "OPERATION_CONFLICT":
    case "PREVIEW_STALE":
    case "REVERT_BLOCKED":
    case "BATCH_INTERSECT":
    case "LAST_ACTIVE_MAP":
    case "TARGET_UNAVAILABLE":
      return 409;
    case "LAYOUT_UNKNOWN":
      return 500;
    case "INVALID_REQUEST":
      return 400;
    default: {
      // 穷尽性检查：新增 code 时这里会编译报错。
      const exhaustive: never = code;
      throw new Error(`unhandled map error code: ${String(exhaustive)}`);
    }
  }
}
