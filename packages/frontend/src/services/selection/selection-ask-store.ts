export type SelectionAskMode = "menu" | "pill";

export interface SelectionAskAnchor {
  x: number;
  y: number;
  rect?: { left: number; top: number; right: number; bottom: number; width: number; height: number };
}

export interface SelectionAskRequest {
  context: import("@knowledge-world/shared").SelectionContext;
  anchor: SelectionAskAnchor;
  mode: SelectionAskMode;
}

let current: SelectionAskRequest | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function openSelectionAsk(request: SelectionAskRequest): void {
  current = request;
  notify();
}

export function setSelectionAskMode(mode: SelectionAskMode): void {
  if (!current || current.mode === mode) return;
  current = { ...current, mode };
  notify();
}

export function closeSelectionAsk(): void {
  if (current === null) return;
  current = null;
  notify();
}

export function getSelectionAskSnapshot(): SelectionAskRequest | null {
  return current;
}

export function subscribeSelectionAsk(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 仅测试使用：清空状态，避免用例间串扰。 */
export function resetSelectionAskStore(): void {
  current = null;
  listeners.clear();
}
