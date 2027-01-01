export type AppDialogTone = "default" | "warning" | "danger";
export type UnsavedDialogResult = "save" | "discard" | "cancel";

export interface AlertDialogOptions {
  readonly title?: string;
  readonly message: string;
  readonly confirmLabel?: string;
  readonly tone?: AppDialogTone;
}

export interface ConfirmDialogOptions {
  readonly title?: string;
  readonly message: string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly tone?: AppDialogTone;
}

export interface PromptDialogOptions {
  readonly title?: string;
  readonly message: string;
  readonly defaultValue?: string;
  readonly placeholder?: string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
}

export type AppDialogRequest =
  | {
      readonly id: number;
      readonly kind: "alert";
      readonly options: AlertDialogOptions;
      readonly resolve: () => void;
    }
  | {
      readonly id: number;
      readonly kind: "confirm";
      readonly options: ConfirmDialogOptions;
      readonly resolve: (accepted: boolean) => void;
    }
  | {
      readonly id: number;
      readonly kind: "unsaved";
      readonly options: ConfirmDialogOptions;
      readonly resolve: (result: UnsavedDialogResult) => void;
    }
  | {
      readonly id: number;
      readonly kind: "prompt";
      readonly options: PromptDialogOptions;
      readonly resolve: (value: string | null) => void;
    };

export interface AppDialogSnapshot {
  readonly active: AppDialogRequest | null;
  readonly primaryHostId: symbol | null;
}

type SettleInput =
  | { readonly accepted: true; readonly value?: string }
  | { readonly accepted: false; readonly discard?: true };

let nextDialogId = 1;
const queue: AppDialogRequest[] = [];
const mountedHosts: symbol[] = [];
const listeners = new Set<() => void>();

let snapshot: AppDialogSnapshot = {
  active: null,
  primaryHostId: null,
};

function notify(): void {
  snapshot = {
    active: queue[0] ?? null,
    primaryHostId: mountedHosts[0] ?? null,
  };
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeAppDialog(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getAppDialogSnapshot(): AppDialogSnapshot {
  return snapshot;
}

export function registerAppDialogHost(hostId: symbol): () => void {
  mountedHosts.push(hostId);
  notify();
  return () => {
    const idx = mountedHosts.indexOf(hostId);
    if (idx >= 0) {
      mountedHosts.splice(idx, 1);
      notify();
    }
  };
}

export function alertDialog(input: string | AlertDialogOptions): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  const options: AlertDialogOptions = typeof input === "string" ? { message: input } : input;
  return new Promise<void>((resolve) => {
    queue.push({ id: nextDialogId++, kind: "alert", options, resolve });
    notify();
  });
}

export function confirmDialog(input: string | ConfirmDialogOptions): Promise<boolean> {
  if (typeof window === "undefined") return Promise.resolve(false);
  const options: ConfirmDialogOptions = typeof input === "string" ? { message: input } : input;
  return new Promise<boolean>((resolve) => {
    queue.push({ id: nextDialogId++, kind: "confirm", options, resolve });
    notify();
  });
}

export function unsavedDialog(options: ConfirmDialogOptions): Promise<UnsavedDialogResult> {
  if (typeof window === "undefined") return Promise.resolve("cancel");
  return new Promise<UnsavedDialogResult>((resolve) => {
    queue.push({ id: nextDialogId++, kind: "unsaved", options, resolve });
    notify();
  });
}

export function promptDialog(
  input: string | PromptDialogOptions,
  defaultValue?: string,
): Promise<string | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  const options: PromptDialogOptions =
    typeof input === "string" ? { message: input, defaultValue } : input;
  return new Promise<string | null>((resolve) => {
    queue.push({ id: nextDialogId++, kind: "prompt", options, resolve });
    notify();
  });
}

export function settleActiveAppDialog(result: SettleInput): void {
  const current = queue.shift();
  if (!current) return;
  notify();
  if (current.kind === "alert") {
    current.resolve();
  } else if (current.kind === "confirm") {
    current.resolve(result.accepted);
  } else if (current.kind === "unsaved") {
    current.resolve(result.accepted ? "save" : result.discard ? "discard" : "cancel");
  } else {
    current.resolve(result.accepted ? (result.value ?? "") : null);
  }
}

/** Cancel and discard any pending dialogs. Used in test teardown to isolate cases. */
export function resetAppDialogQueue(): void {
  if (queue.length === 0) return;
  const pending = queue.splice(0, queue.length);
  notify();
  for (const item of pending) {
    if (item.kind === "alert") item.resolve();
    else if (item.kind === "confirm") item.resolve(false);
    else if (item.kind === "unsaved") item.resolve("cancel");
    else item.resolve(null);
  }
}
