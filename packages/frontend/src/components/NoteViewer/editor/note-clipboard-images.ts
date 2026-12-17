import { ChatImageMediaTypeSchema } from "@knowledge-world/shared";

export interface PastedNoteImage {
  readonly path: string;
  readonly name: string;
}

export interface ClipboardImageSource {
  readonly files: ArrayLike<File>;
  readonly items?: ArrayLike<{
    readonly kind: string;
    readonly type: string;
    getAsFile(): File | null;
  }>;
}

function isSupportedImageFile(file: File): boolean {
  return ChatImageMediaTypeSchema.safeParse(file.type).success;
}

/**
 * Returns only raster image files from a paste event. Text/HTML and non-image
 * files stay on the normal paste path.
 */
export function collectClipboardImageFiles(
  clipboard: ClipboardImageSource | null | undefined,
): readonly File[] {
  if (!clipboard) return [];
  const files = Array.from(clipboard.files).filter(isSupportedImageFile);
  if (files.length > 0) return files;
  const items = clipboard.items;
  if (!items) return [];
  const seen = new Set<File>();
  const fromItems: File[] = [];
  for (const item of Array.from(items)) {
    if (item.kind !== "file" || !ChatImageMediaTypeSchema.safeParse(item.type).success) continue;
    const file = item.getAsFile();
    if (!file || seen.has(file) || !isSupportedImageFile(file)) continue;
    seen.add(file);
    fromItems.push(file);
  }
  return fromItems;
}
