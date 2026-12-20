import type { SelectionPrompt } from "@knowledge-world/shared";
import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";

// ---------------------------------------------------------------------------
// Selection menu preset prompts (cross-device, stored on backend)
// ---------------------------------------------------------------------------

export interface SelectionPromptsResponse {
  prompts: SelectionPrompt[];
  customized: boolean;
}

export async function apiGetSelectionPrompts(
  userId: string,
  transport: Transport = defaultTransport(),
): Promise<SelectionPromptsResponse> {
  return transport.request("selection-prompts:get", {
    _url: `/api/selection-prompts/${encodeURIComponent(userId)}`,
    userId,
  }) as Promise<SelectionPromptsResponse>;
}

export async function apiPutSelectionPrompts(
  userId: string,
  prompts: readonly SelectionPrompt[],
  transport: Transport = defaultTransport(),
): Promise<SelectionPromptsResponse> {
  return transport.request("selection-prompts:put", {
    _url: `/api/selection-prompts/${encodeURIComponent(userId)}`,
    _method: "PUT",
    userId,
    prompts,
  }) as Promise<SelectionPromptsResponse>;
}
