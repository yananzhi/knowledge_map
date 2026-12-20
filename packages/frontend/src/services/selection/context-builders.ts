import {
  SelectionContextSchema,
  type SelectionContext,
  type SelectionLocation,
  type SelectionMarkdownRange,
} from "@knowledge-world/shared";
import type { ExtractedDomSelection } from "./dom-selection.js";
import type { SelectionBridgePayload } from "./page-bridge-script.js";

function locationFromExtracted(extracted: ExtractedDomSelection, extra: Partial<SelectionLocation> = {}): SelectionLocation {
  return {
    headingPath: extracted.headingPath,
    ...(extracted.blockTag ? { blockTag: extracted.blockTag } : {}),
    ...(extracted.blockIndex !== undefined ? { blockIndex: extracted.blockIndex } : {}),
    ...(extracted.startOffset !== undefined ? { startOffset: extracted.startOffset } : {}),
    ...(extracted.endOffset !== undefined ? { endOffset: extracted.endOffset } : {}),
    ...(extracted.prefix ? { prefix: extracted.prefix } : {}),
    ...(extracted.suffix ? { suffix: extracted.suffix } : {}),
    ...extra,
  };
}

/** Build a validated SelectionContext for a learning/help page selection. */
export function buildPageSelectionContext(
  payload: SelectionBridgePayload,
  url: string,
  parsed: { nodeId?: string; fileName?: string } | null,
): SelectionContext | null {
  const candidate = {
    text: payload.text,
    truncated: payload.truncated,
    source: {
      type: "page" as const,
      ...(parsed?.nodeId ? { nodeId: parsed.nodeId.slice(0, 120) } : {}),
      ...(parsed?.fileName ? { htmlFile: parsed.fileName.slice(0, 200) } : {}),
      ...(payload.pageTitle ? { pageTitle: payload.pageTitle.slice(0, 200) } : {}),
      pageUrl: url.slice(0, 500),
    },
    location: {
      ...payload.location,
      headingPath: payload.location.headingPath.slice(0, 8).map((item) => item.slice(0, 120)),
    },
  };
  const parsedCtx = SelectionContextSchema.safeParse(candidate);
  return parsedCtx.success ? parsedCtx.data : null;
}

export interface NoteSelectionSnapshot {
  nodeId: string;
  noteUid: string;
  label: string;
  revision?: string;
}

/** Build a validated SelectionContext for a note editor selection. */
export function buildNoteSelectionContext(
  snapshot: NoteSelectionSnapshot,
  extracted: ExtractedDomSelection,
  markdownSelection?: SelectionMarkdownRange,
): SelectionContext | null {
  const safeHeadingPath = (paths: string[]): string[] => paths.slice(0, 8).map((item) => item.slice(0, 120));
  const candidate = {
    text: extracted.text,
    truncated: extracted.truncated,
    source: {
      type: "note" as const,
      nodeId: snapshot.nodeId.slice(0, 120),
      noteUid: snapshot.noteUid,
      noteTitle: snapshot.label.slice(0, 200),
      ...(snapshot.revision ? { revision: snapshot.revision.slice(0, 200) } : {}),
    },
    location: {
      ...locationFromExtracted(extracted, markdownSelection ? { markdownSelection } : {}),
      headingPath: safeHeadingPath(extracted.headingPath),
    },
  };
  const parsed = SelectionContextSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export interface WrongbookSelectionMeta {
  nodeId: string;
  entryId?: string;
  questionIndex?: number;
  questionTitle?: string;
  field?: "question" | "answer" | "explanation";
  headingPath?: string[];
}

/** Build a validated SelectionContext for a wrongbook selection. */
export function buildWrongbookSelectionContext(
  extracted: ExtractedDomSelection,
  meta: WrongbookSelectionMeta,
): SelectionContext | null {
  const safeHeadingPath = (paths: string[]): string[] => paths.slice(0, 8).map((item) => item.slice(0, 120));
  const headingPath = safeHeadingPath(
    meta.headingPath && meta.headingPath.length > 0 ? meta.headingPath : extracted.headingPath,
  );
  const candidate = {
    text: extracted.text,
    truncated: extracted.truncated,
    source: {
      type: "wrongbook" as const,
      nodeId: meta.nodeId.slice(0, 120),
      ...(meta.entryId ? { entryId: meta.entryId.slice(0, 120) } : {}),
      ...(meta.questionIndex !== undefined ? { questionIndex: meta.questionIndex } : {}),
      ...(meta.questionTitle ? { questionTitle: meta.questionTitle.slice(0, 200) } : {}),
    },
    location: locationFromExtracted(extracted, {
      ...(meta.field ? { field: meta.field } : {}),
      headingPath,
    }),
  };
  const parsed = SelectionContextSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}
