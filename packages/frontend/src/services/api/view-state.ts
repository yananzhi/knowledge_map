import type { ViewState, ViewStatePutBody } from "@knowledge-world/shared";
import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";

// ---------------------------------------------------------------------------
// View-state sync (cross-device UI state)
// ---------------------------------------------------------------------------

export async function apiGetViewState(
  userId: string,
  transport: Transport = defaultTransport(),
): Promise<{ viewState: ViewState }> {
  return transport.request("view-state:get", {
    _url: `/api/view-state/${encodeURIComponent(userId)}`,
    userId,
  }) as Promise<{ viewState: ViewState }>;
}

export async function apiPutViewState(
  userId: string,
  body: ViewStatePutBody,
  transport: Transport = defaultTransport(),
): Promise<{ viewState: ViewState }> {
  return transport.request("view-state:put", {
    _url: `/api/view-state/${encodeURIComponent(userId)}`,
    _method: "PUT",
    userId,
    ...body,
  }) as Promise<{ viewState: ViewState }>;
}
