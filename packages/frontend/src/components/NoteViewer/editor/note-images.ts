import {
  CHAT_IMAGE_MAX_BYTES,
  CHAT_MESSAGE_MAX_IMAGES,
  ChatImageMediaTypeSchema,
  type NoteImageStageResult,
  type NoteScope,
} from "@knowledge-world/shared";
import { apiCancelNoteImage, apiStageNoteImage } from "../../../services/api/notes.js";

export type NoteImageQueueStatus = "queued" | "uploading" | "ready" | "published" | "failed";

export interface NoteImageQueueItem {
  readonly id: string;
  readonly name: string;
  readonly byteLength: number;
  readonly status: NoteImageQueueStatus;
  readonly path: string | null;
  readonly uploadId: string | null;
  readonly replacesPath: string | null;
  readonly error: string | null;
}

interface MutableNoteImageQueueItem {
  readonly id: string;
  readonly requestId: string;
  readonly file: File;
  readonly replacesPath: string | null;
  order: number;
  status: NoteImageQueueStatus | "cleanup-pending" | "cleanup-failed";
  result: NoteImageStageResult | null;
  publishedPath: string | null;
  error: string | null;
  validationError: boolean;
  removed: boolean;
}

export interface NoteImageQueueOptions {
  readonly stage: (file: File, requestId: string) => Promise<NoteImageStageResult>;
  readonly cancel: (uploadId: string) => Promise<void>;
  readonly maxConcurrent?: number;
  readonly createId?: () => string;
}

export interface NoteImageApiQueueOptions {
  readonly scope: NoteScope;
  readonly nodeId: string;
  readonly noteUid: string;
  readonly createId?: () => string;
}

export type NoteImageQueueListener = (items: readonly NoteImageQueueItem[]) => void;

const DEFAULT_CONCURRENT_UPLOADS = 2;

function createRandomId(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }
  if (typeof cryptoApi?.getRandomValues !== "function") {
    throw new Error("Secure UUID generation is unavailable");
  }

  // HTTP LAN origins expose getRandomValues, while randomUUID requires a secure context.
  const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        reject(new Error("The selected image could not be encoded"));
        return;
      }
      const separator = reader.result.indexOf(",");
      if (separator < 0 || separator === reader.result.length - 1) {
        reject(new Error("The selected image has no encoded bytes"));
        return;
      }
      resolve(reader.result.slice(separator + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error("The selected image could not be read"));
    reader.onabort = () => reject(new Error("Reading the selected image was cancelled"));
    reader.readAsDataURL(file);
  });
}

function validateImageFile(file: File): string | null {
  if (!ChatImageMediaTypeSchema.safeParse(file.type).success) {
    return "Unsupported image format. Choose PNG, JPEG, WebP, or GIF.";
  }
  if (file.size < 1 || file.size > CHAT_IMAGE_MAX_BYTES) {
    return "An image must be between 1 byte and 20 MiB.";
  }
  return null;
}

export function createNoteImageApiQueue(options: NoteImageApiQueueOptions): NoteImageQueue {
  const createId = options.createId ?? createRandomId;
  return new NoteImageQueue({
    createId,
    stage: async (file, requestId) => {
      const mediaType = ChatImageMediaTypeSchema.parse(file.type);
      const base64 = await readFileAsBase64(file);
      return apiStageNoteImage(options.scope, options.nodeId, {
        requestId,
        noteUid: options.noteUid,
        fileName: file.name,
        mediaType,
        base64,
      });
    },
    cancel: (uploadId) => apiCancelNoteImage(
      options.scope,
      options.nodeId,
      uploadId,
      options.noteUid,
      createId(),
    ),
  });
}

/** Keeps editor placeholders ordered while image uploads finish independently. */
export class NoteImageQueue {
  private readonly createId: () => string;
  private readonly maxConcurrent: number;
  private readonly entries = new Map<string, MutableNoteImageQueueItem>();
  private readonly listeners = new Set<NoteImageQueueListener>();
  private readonly tasks = new Set<Promise<void>>();
  private activeUploads = 0;
  private nextOrder = 0;

  constructor(private readonly options: NoteImageQueueOptions) {
    this.createId = options.createId ?? createRandomId;
    this.maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? DEFAULT_CONCURRENT_UPLOADS));
  }

  add(file: File, replacesPath?: string): string {
    const id = this.createId();
    const requestId = this.createId();
    const count = [...this.entries.values()].filter((entry) => !entry.removed).length;
    const validationError = count >= CHAT_MESSAGE_MAX_IMAGES
      ? `A note save can include at most ${CHAT_MESSAGE_MAX_IMAGES} new images at a time.`
      : validateImageFile(file);
    const entry: MutableNoteImageQueueItem = {
      id,
      requestId,
      file,
      replacesPath: replacesPath ?? null,
      order: this.nextOrder,
      status: validationError ? "failed" : "queued",
      result: null,
      publishedPath: null,
      error: validationError,
      validationError: validationError !== null,
      removed: false,
    };
    this.nextOrder += 1;
    this.entries.set(id, entry);
    this.emit();
    this.pump();
    return id;
  }

  addMany(files: readonly File[]): readonly string[] {
    return files.map((file) => this.add(file));
  }

  retry(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry || entry.removed || entry.status !== "failed" || entry.validationError) return false;
    entry.status = "queued";
    entry.error = null;
    this.emit();
    this.pump();
    return true;
  }

  async remove(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || entry.removed) return;
    entry.removed = true;
    if (entry.status === "ready" && entry.result) {
      void this.startCleanup(entry, entry.result.uploadId);
    } else if (entry.status !== "uploading") {
      this.entries.delete(id);
    }
    this.emit();
    this.pump();
  }

  async retryCleanup(id: string): Promise<boolean> {
    const entry = this.entries.get(id);
    if (!entry || !entry.removed || entry.status !== "cleanup-failed" || !entry.result) return false;
    this.startCleanup(entry, entry.result.uploadId);
    await this.waitForIdle();
    return !this.entries.has(id);
  }

  markPublished(uploadIds: readonly string[]): void {
    const publishedIds = new Set(uploadIds);
    for (const entry of this.entries.values()) {
      if (!entry.removed && entry.result && publishedIds.has(entry.result.uploadId)) {
        entry.status = "published";
        entry.publishedPath = entry.result.path;
        entry.result = null;
      }
    }
    this.emit();
  }

  getItems(): readonly NoteImageQueueItem[] {
    return [...this.entries.values()]
      .filter((entry) => !entry.removed)
      .sort((left, right) => left.order - right.order)
      .map((entry) => ({
        id: entry.id,
        name: entry.file.name,
        byteLength: entry.file.size,
        status: entry.status === "cleanup-pending" || entry.status === "cleanup-failed" ? "failed" : entry.status,
        path: entry.result?.path ?? entry.publishedPath,
        uploadId: entry.status === "ready" ? entry.result?.uploadId ?? null : null,
        replacesPath: entry.replacesPath,
        error: entry.error,
      }));
  }

  getCleanupFailures(): readonly { readonly id: string; readonly name: string; readonly error: string }[] {
    return [...this.entries.values()]
      .filter((entry) => entry.removed && entry.status === "cleanup-failed")
      .map((entry) => ({ id: entry.id, name: entry.file.name, error: entry.error ?? "Image cleanup failed" }));
  }
  getReadyUploadIds(): readonly string[] {
    return this.getItems()
      .flatMap((entry) => entry.status === "ready" && entry.uploadId ? [entry.uploadId] : []);
  }

  canPublish(): boolean {
    return this.getItems().every((entry) => entry.status === "ready" || entry.status === "published");
  }

  subscribe(listener: NoteImageQueueListener): () => void {
    this.listeners.add(listener);
    listener(this.getItems());
    return () => this.listeners.delete(listener);
  }

  async whenIdle(): Promise<void> {
    await this.waitForIdle();
  }

  async dispose(): Promise<void> {
    const entries = [...this.entries.values()].filter((entry) => !entry.removed);
    for (const entry of entries) await this.remove(entry.id);
    await this.waitForIdle();
  }

  private pump(): void {
    while (this.activeUploads < this.maxConcurrent) {
      const next = [...this.entries.values()]
        .filter((entry) => !entry.removed && entry.status === "queued")
        .sort((left, right) => left.order - right.order)[0];
      if (!next) return;
      next.status = "uploading";
      this.activeUploads += 1;
      const task = this.upload(next);
      this.tasks.add(task);
      void task.then(() => this.tasks.delete(task));
    }
    this.emit();
  }

  private async upload(entry: MutableNoteImageQueueItem): Promise<void> {
    this.emit();
    try {
      const result = await this.options.stage(entry.file, entry.requestId);
      entry.result = result;
      if (entry.removed) {
        await this.startCleanup(entry, result.uploadId);
      } else {
        entry.status = "ready";
        entry.error = null;
      }
    } catch (error) {
      if (entry.removed) {
        this.entries.delete(entry.id);
      } else {
        entry.status = "failed";
        entry.error = errorMessage(error);
        entry.validationError = false;
      }
    } finally {
      this.activeUploads -= 1;
      this.emit();
      this.pump();
    }
  }

  private startCleanup(entry: MutableNoteImageQueueItem, uploadId: string): Promise<void> {
    entry.status = "cleanup-pending";
    const task = (async () => {
      try {
        await this.options.cancel(uploadId);
        this.entries.delete(entry.id);
        entry.result = null;
        entry.error = null;
      } catch (error) {
        entry.status = "cleanup-failed";
        entry.error = errorMessage(error);
      }
      this.emit();
    })();
    this.tasks.add(task);
    void task.then(() => this.tasks.delete(task));
    return task;
  }

  private async waitForIdle(): Promise<void> {
    while (this.tasks.size > 0) {
      await Promise.all([...this.tasks]);
    }
  }

  private emit(): void {
    const items = this.getItems();
    for (const listener of this.listeners) listener(items);
  }
}
