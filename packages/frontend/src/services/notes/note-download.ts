/**
 * Download a note as plain Markdown, or as an ordinary Markdown ZIP with
 * fetchable local images. This archive is intentionally NOT a node share
 * package: it has no manifest.json/nodes structure and cannot restore graph
 * relationships.
 */

import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";

export type NoteImageReference =
  | { readonly kind: "local"; readonly path: string }
  | { readonly kind: "external"; readonly url: string };

export interface NoteDownloadResult {
  readonly kind: "markdown" | "zip";
  readonly filename: string;
  readonly blob: Blob;
  readonly missingImages: readonly string[];
  readonly externalImages: readonly string[];
  readonly imageCount: number;
}

export interface BuildNoteDownloadInput {
  readonly title: string;
  readonly markdown: string;
  readonly resolveAsset: (relativePath: string) => Promise<Uint8Array | null>;
  readonly createBlob?: (parts: BlobPart[], options: BlobPropertyBag) => Blob;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function normalizeLocalImagePath(rawUrl: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(rawUrl) || rawUrl.startsWith("//") || rawUrl.startsWith("#")) {
    return null;
  }
  const pathPart = rawUrl.split(/[?#]/, 1)[0] ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    decoded = pathPart;
  }
  if (decoded.length === 0 || decoded.includes("\\") || decoded.includes("\0")
    || decoded.startsWith("/") || /^[a-z]:/i.test(decoded)) {
    return null;
  }
  const trimmed = decoded.startsWith("./") ? decoded.slice(2) : decoded;
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return null;
  }
  return `./${segments.join("/")}`;
}

function classifyImageUrl(url: string): NoteImageReference | null {
  if (/^https?:\/\//i.test(url) || url.startsWith("//")) {
    return { kind: "external", url };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("#")) return null;
  const local = normalizeLocalImagePath(url);
  return local ? { kind: "local", path: local } : null;
}

/** Collect inline/reference Markdown images, skipping code and external URLs as local assets. */
export function collectMarkdownDownloadImages(markdown: string): NoteImageReference[] {
  const tree: unknown = unified().use(remarkParse).use(remarkCjkFriendly).parse(markdown);
  const definitions = new Map<string, string>();
  const collectDefinitions = (node: unknown): void => {
    if (!isRecord(node)) return;
    if (node.type === "definition" && typeof node.identifier === "string" && typeof node.url === "string") {
      const identifier = node.identifier.trim().replace(/\s+/g, " ").toLowerCase();
      if (!definitions.has(identifier)) definitions.set(identifier, node.url);
      return;
    }
    if (Array.isArray(node.children)) for (const child of node.children) collectDefinitions(child);
  };
  collectDefinitions(tree);
  const images: NoteImageReference[] = [];
  const seen = new Set<string>();
  const add = (url: string): void => {
    const classified = classifyImageUrl(url);
    if (!classified) return;
    const key = classified.kind === "local" ? `local:${classified.path}` : `external:${classified.url}`;
    if (seen.has(key)) return;
    seen.add(key);
    images.push(classified);
  };
  const visit = (node: unknown): void => {
    if (!isRecord(node)) return;
    if (node.type === "code" || node.type === "inlineCode") return;
    if (node.type === "image" && typeof node.url === "string") {
      add(node.url);
    } else if (node.type === "imageReference" && typeof node.identifier === "string") {
      const identifier = node.identifier.trim().replace(/\s+/g, " ").toLowerCase();
      const url = definitions.get(identifier);
      if (url !== undefined) add(url);
    }
    if (Array.isArray(node.children)) for (const child of node.children) visit(child);
  };
  visit(tree);
  return images;
}

export function safeNoteDownloadBaseName(title: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned.length > 0 ? cleaned : "note";
}

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]!;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

function u16(value: number): Uint8Array {
  return Uint8Array.of(value & 0xff, (value >>> 8) & 0xff);
}

function u32(value: number): Uint8Array {
  return Uint8Array.of(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
}

/** Minimal deterministic ZIP writer with stored (uncompressed) UTF-8 entries. */
export function buildStoredZip(entries: ReadonlyArray<{ readonly name: string; readonly data: Uint8Array }>): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let localOffset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const data = entry.data;
    const crc = crc32(data);
    const local = concatBytes([
      u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(0), u16(0),
      u32(crc), u32(data.byteLength), u32(data.byteLength), u16(name.byteLength), u16(0), name, data,
    ]);
    const central = concatBytes([
      u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(0), u16(0),
      u32(crc), u32(data.byteLength), u32(data.byteLength), u16(name.byteLength),
      u16(0), u16(0), u16(0), u16(0), u32(0), u32(localOffset), name,
    ]);
    localParts.push(local);
    centralParts.push(central);
    localOffset += local.byteLength;
  }
  const centralDirectory = concatBytes(centralParts);
  const eocd = concatBytes([
    u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length),
    u32(centralDirectory.byteLength), u32(localOffset), u16(0),
  ]);
  return concatBytes([...localParts, centralDirectory, eocd]);
}

export async function buildNoteDownload(input: BuildNoteDownloadInput): Promise<NoteDownloadResult> {
  const references = collectMarkdownDownloadImages(input.markdown);
  const localPaths = references.filter((reference) => reference.kind === "local").map((reference) => reference.path);
  const externalImages = references.filter((reference) => reference.kind === "external").map((reference) => reference.url);
  const missingImages: string[] = [];
  const imageEntries: Array<{ name: string; data: Uint8Array }> = [];
  for (const localPath of localPaths) {
    let bytes: Uint8Array | null = null;
    try {
      bytes = await input.resolveAsset(localPath);
    } catch {
      bytes = null;
    }
    if (bytes && bytes.byteLength > 0) {
      imageEntries.push({ name: localPath.slice(2), data: bytes });
    } else {
      missingImages.push(localPath);
    }
  }
  const makeBlob = input.createBlob ?? ((parts, options) => new Blob(parts, options));
  const base = safeNoteDownloadBaseName(input.title);
  if (localPaths.length === 0) {
    return {
      kind: "markdown",
      filename: `${base}.md`,
      blob: makeBlob([input.markdown], { type: "text/markdown;charset=utf-8" }),
      missingImages,
      externalImages,
      imageCount: 0,
    };
  }
  const encoder = new TextEncoder();
  const entries: Array<{ name: string; data: Uint8Array }> = [
    { name: "note.md", data: encoder.encode(input.markdown) },
    ...imageEntries,
  ];
  if (missingImages.length > 0 || externalImages.length > 0) {
    const lines = [
      "Images not included in this Markdown archive:",
      ...missingImages.map((path) => `${path} (missing)`),
      ...externalImages.map((url) => `${url} (external)`),
      "",
    ];
    entries.push({ name: "missing-images.txt", data: encoder.encode(lines.join("\n")) });
  }
  const builtZip = buildStoredZip(entries);
  const zipBytes = new Uint8Array(builtZip.byteLength);
  zipBytes.set(builtZip);
  return {
    kind: "zip",
    filename: `${base}.zip`,
    blob: makeBlob([zipBytes], { type: "application/zip" }),
    missingImages,
    externalImages,
    imageCount: imageEntries.length,
  };
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
