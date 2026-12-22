/**
 * Atomic file publication + raw fingerprints used by the transaction journal.
 * Single-file publish uses a same-directory temp + fsync + rename (existing
 * atomicRename handles Windows transient sharing violations).
 */
import fs from "node:fs";
import fse from "fs-extra";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { atomicRename } from "./atomic-rename.js";

export type FileFingerprint =
  | { readonly kind: "absent" }
  | { readonly kind: "file"; readonly sha256: string; readonly size: number }
  | { readonly kind: "dir" };

export const ABSENT_FINGERPRINT: FileFingerprint = { kind: "absent" };

export function fingerprintOfContent(content: Buffer | string): FileFingerprint {
  const buf = typeof content === "string" ? Buffer.from(content, "utf-8") : content;
  return {
    kind: "file",
    sha256: createHash("sha256").update(buf).digest("hex"),
    size: buf.byteLength,
  };
}

export async function fingerprintPath(target: string): Promise<FileFingerprint> {
  let stat: fs.Stats;
  try {
    stat = await fse.stat(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return ABSENT_FINGERPRINT;
    throw err;
  }
  if (stat.isDirectory()) return { kind: "dir" };
  if (!stat.isFile()) {
    throw new Error(`concurrency: unsupported filesystem entry at ${target}`);
  }
  const buf = await fse.readFile(target);
  return {
    kind: "file",
    sha256: createHash("sha256").update(buf).digest("hex"),
    size: buf.byteLength,
  };
}

export function fingerprintsEqual(a: FileFingerprint, b: FileFingerprint): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "file" && b.kind === "file") {
    return a.sha256 === b.sha256 && a.size === b.size;
  }
  return true;
}

/** fsync a directory entry (best effort; unsupported on Windows). */
export async function syncDirectory(dir: string): Promise<void> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(dir, "r");
    await handle.sync();
  } catch {
    // Directory fsync is not supported on Windows; durable guarantees are documented as FS-dependent.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Write a file durably (open + write + sync + close). */
export async function writeFileDurable(target: string, data: string | Buffer): Promise<void> {
  const handle = await fs.promises.open(target, "w");
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export interface AtomicWriteOptions {
  readonly ensureDir?: boolean;
}

export async function writeFileAtomic(
  target: string,
  data: string | Buffer,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const dir = path.dirname(target);
  if (options.ensureDir !== false) {
    await fse.ensureDir(dir);
  }
  const tmp = path.join(
    dir,
    `.${path.basename(target)}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`,
  );
  try {
    await writeFileDurable(tmp, data);
    await atomicRename(tmp, target);
    await syncDirectory(dir);
  } catch (err) {
    await fse.remove(tmp).catch(() => undefined);
    throw err;
  }
}

export async function writeJsonAtomic(target: string, value: unknown): Promise<void> {
  await writeFileAtomic(target, JSON.stringify(value, null, 2));
}

export async function readJsonIfExists(target: string): Promise<unknown> {
  try {
    return JSON.parse(await fse.readFile(target, "utf-8")) as unknown;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw err;
  }
}

/** Compare device ids so staged payload/tombstones and targets share a filesystem. */
export async function sameFilesystem(a: string, b: string): Promise<boolean> {
  try {
    const [sa, sb] = await Promise.all([fse.stat(a), fse.stat(b)]);
    // dev may be 0 on some Windows Node builds; only reject when both are meaningful.
    if (sa.dev === 0 && sb.dev === 0) return true;
    return sa.dev === sb.dev;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return true;
    throw err;
  }
}
