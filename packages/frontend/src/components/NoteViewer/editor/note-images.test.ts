import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHAT_IMAGE_MAX_BYTES, type NoteImageStageResult } from "@knowledge-world/shared";
import { NoteImageQueue } from "./note-images.js";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolvePromise: ((value: T) => void) | undefined;
  let rejectPromise: ((reason: unknown) => void) | undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return {
    promise,
    resolve: (value) => {
      if (!resolvePromise) throw new Error("Deferred promise is not initialized");
      resolvePromise(value);
    },
    reject: (reason) => {
      if (!rejectPromise) throw new Error("Deferred promise is not initialized");
      rejectPromise(reason);
    },
  };
}

function image(name: string, type = "image/png", size = 8): File {
  return new File([new Uint8Array(size)], name, { type });
}

function stageResult(name: string): NoteImageStageResult {
  const sha256 = name.padEnd(64, "a").slice(0, 64);
  return {
    uploadId: randomUUID(),
    path: `./assets/${sha256}.png`,
    sha256,
    byteLength: 8,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("D3 note image queue", () => {
  it("uploads images with distinct UUID v4 ids when randomUUID is unavailable over HTTP", async () => {
    vi.stubGlobal("crypto", {
      getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
    });
    const stage = vi.fn(async (_file: File, _requestId: string) => stageResult("http"));
    const queue = new NoteImageQueue({ stage, cancel: async () => undefined });

    const ids = queue.addMany([image("red.png"), image("blue.png")]);
    await queue.whenIdle();

    expect(stage).toHaveBeenCalledTimes(2);
    const generatedIds = [...ids, ...stage.mock.calls.map(([, requestId]) => requestId)];
    expect(new Set(generatedIds).size).toBe(4);
    for (const id of generatedIds) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
    expect(queue.getItems().map((item) => item.status)).toEqual(["ready", "ready"]);
  });

  it.each([undefined, {}])("rejects image uploads without a secure random source (%j)", (cryptoApi) => {
    vi.stubGlobal("crypto", cryptoApi);
    const stage = vi.fn(async () => stageResult("unavailable"));
    const queue = new NoteImageQueue({ stage, cancel: async () => undefined });

    expect(() => queue.add(image("clip.png"))).toThrow("Secure UUID generation is unavailable");
    expect(stage).not.toHaveBeenCalled();
    expect(queue.getItems()).toEqual([]);
  });

  it("G13 keeps insertion order with at most two concurrent uploads", async () => {
    const pending = new Map<string, Deferred<NoteImageStageResult>>();
    const started: string[] = [];
    const results = new Map<string, NoteImageStageResult>();
    let active = 0;
    let maximumActive = 0;
    const queue = new NoteImageQueue({
      maxConcurrent: 2,
      stage: (file) => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        started.push(file.name);
        const task = deferred<NoteImageStageResult>();
        pending.set(file.name, task);
        return task.promise.finally(() => { active -= 1; });
      },
      cancel: async () => undefined,
    });

    const ids = queue.addMany([image("red.png"), image("blue.png"), image("green.png")]);
    await vi.waitFor(() => expect(started).toEqual(["red.png", "blue.png"]));
    const blue = pending.get("blue.png");
    if (!blue) throw new Error("Blue upload was not started");
    const blueResult = stageResult("b");
    results.set("blue.png", blueResult);
    blue.resolve(blueResult);
    await vi.waitFor(() => expect(started).toEqual(["red.png", "blue.png", "green.png"]));
    const red = pending.get("red.png");
    const green = pending.get("green.png");
    if (!red || !green) throw new Error("An expected upload was not started");
    const redResult = stageResult("r");
    const greenResult = stageResult("g");
    results.set("red.png", redResult);
    results.set("green.png", greenResult);
    red.resolve(redResult);
    green.resolve(greenResult);
    await queue.whenIdle();

    expect(maximumActive).toBe(2);
    expect(queue.getItems().map((entry) => entry.id)).toEqual(ids);
    expect(queue.getItems().map((entry) => entry.name)).toEqual(["red.png", "blue.png", "green.png"]);
    expect(queue.getItems().map((entry) => entry.status)).toEqual(["ready", "ready", "ready"]);
    expect(queue.getReadyUploadIds()).toEqual([
      results.get("red.png")?.uploadId,
      results.get("blue.png")?.uploadId,
      results.get("green.png")?.uploadId,
    ]);
    expect(queue.canPublish()).toBe(true);
  });

  it("G13 cancels an upload that finishes after its placeholder was removed", async () => {
    const pending = deferred<NoteImageStageResult>();
    const cancel = vi.fn(async () => undefined);
    const queue = new NoteImageQueue({
      stage: async () => pending.promise,
      cancel,
    });
    const id = queue.add(image("late.png"));
    await vi.waitFor(() => expect(queue.getItems()[0]?.status).toBe("uploading"));

    await queue.remove(id);
    const result = stageResult("l");
    pending.resolve(result);
    await queue.whenIdle();

    expect(queue.getItems()).toEqual([]);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(result.uploadId);
    expect(queue.getCleanupFailures()).toEqual([]);
  });

  it("G13 leaves a replaced image path untouched when the replacement fails", async () => {
    let attempts = 0;
    const queue = new NoteImageQueue({
      stage: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("network unavailable");
        return stageResult("n");
      },
      cancel: async () => undefined,
    });
    const id = queue.add(image("replacement.png"), "./assets/original.png");
    await queue.whenIdle();
    const failed = queue.getItems()[0];
    expect(failed?.status).toBe("failed");
    expect(failed?.path).toBeNull();
    expect(failed?.replacesPath).toBe("./assets/original.png");
    expect(queue.canPublish()).toBe(false);

    expect(queue.retry(id)).toBe(true);
    await queue.whenIdle();
    const ready = queue.getItems()[0];
    expect(ready?.status).toBe("ready");
    expect(ready?.path).not.toBe("./assets/original.png");
    expect(ready?.replacesPath).toBe("./assets/original.png");
    expect(attempts).toBe(2);
  });

  it("retries cleanup after removing an uploaded placeholder", async () => {
    let attempts = 0;
    const queue = new NoteImageQueue({
      stage: async () => stageResult("cleanup"),
      cancel: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("temporary cleanup failure");
      },
    });
    const id = queue.add(image("remove.png"));
    await queue.whenIdle();
    const uploadId = queue.getItems()[0]?.uploadId;
    expect(uploadId).not.toBeNull();

    await queue.remove(id);
    expect(queue.getCleanupFailures()).toHaveLength(1);
    expect(await queue.retryCleanup(id)).toBe(true);
    expect(queue.getItems()).toEqual([]);
    expect(queue.getCleanupFailures()).toEqual([]);
    expect(attempts).toBe(2);
  });

  it("enforces the eight-image batch limit without reordering earlier placeholders", async () => {
    const queue = new NoteImageQueue({
      stage: async (file) => stageResult(file.name),
      cancel: async () => undefined,
    });
    const files = Array.from({ length: 9 }, (_, index) => image("image-" + (index + 1) + ".png"));
    const ids = queue.addMany(files);
    await queue.whenIdle();

    expect(queue.getItems()).toHaveLength(9);
    expect(queue.getItems().slice(0, 8).every((entry) => entry.status === "ready")).toBe(true);
    expect(queue.getItems()[8]?.status).toBe("failed");
    expect(queue.getItems()[8]?.error).toBe("A note save can include at most 8 new images at a time.");
    expect(queue.getItems().map((entry) => entry.id)).toEqual(ids);
    expect(queue.canPublish()).toBe(false);
  });
  it("rejects unsupported and oversized image files before upload", async () => {
    const stage = vi.fn(async () => stageResult("x"));
    const queue = new NoteImageQueue({ stage, cancel: async () => undefined });
    queue.add(image("vector.svg", "image/svg+xml"));
    queue.add(image("too-large.png", "image/png", CHAT_IMAGE_MAX_BYTES + 1));
    await queue.whenIdle();

    expect(stage).not.toHaveBeenCalled();
    expect(queue.getItems().map((entry) => entry.status)).toEqual(["failed", "failed"]);
    expect(queue.getItems().map((entry) => entry.error)).toEqual([
      "Unsupported image format. Choose PNG, JPEG, WebP, or GIF.",
      "An image must be between 1 byte and 20 MiB.",
    ]);
    expect(queue.canPublish()).toBe(false);
  });
});
