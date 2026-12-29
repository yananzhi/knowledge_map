/**
 * Chat tools for Markdown notes.
 *
 * read_note only reads the bound target and registers referencable ranges.
 * edit_note and create_note write directly to the note (note.md + Git version);
 * the note's own Git history is the rollback mechanism, so there is no
 * confirm/apply proposal step.
 */

import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { NoteChatTarget, NoteSnapshot } from "@knowledge-world/shared";
import { logWarn } from "../../services/logger.js";
import { NoteServiceError } from "../../services/notes/note-service.js";
import { isValidNoteSelection } from "../../services/notes/note-selection.js";
import type { AgentToolDef, ToolResult } from "./types.js";
import type {
  NoteRange,
  NoteToolWiring,
  NoteTurnReadState,
  ToolContext,
} from "./context.js";

const MAX_READ_CHARS = 30_000;
const MIN_READ_CHARS = 1_000;
const MAX_READ_CHARS_LIMIT = 100_000;

export const NOTE_TOOL_PROMPT_RULES = [
  "## 笔记目标（本轮）",
  "- 用户本轮可能绑定了一篇 Markdown 笔记；用户、地图、会话和权限由服务端绑定，不能自行切换或扩大已有笔记目标。",
  "- 普通提问只回答，不调用 edit_note 或 create_note；只有用户明确要求修改、追加、重写或新建笔记时才动手。普通知识点/HTML 页面的新建仍用 create_node，不要用 create_note 代替。",
  "- 目标是已有笔记时：修改前必须先调用 read_note，拿到最新版本号与原文。edit_note 的 baseRevision 必须是本轮 read_note 返回的版本号；replace-text 的 oldText 必须逐字复制自本轮 read_note 返回的正文（含空白与换行）；replace-selection 只能引用选区 s1；整稿范围 d1 / rewrite 仅在完整读完且用户明确要求整篇重写时可用；若 rewrite 被拒，不要改用局部替换冒充整篇重写，确需整篇覆盖时调用 ask_user 说明会覆盖整篇笔记并请用户确认，用户确认后可在本轮重试 rewrite。不能猜测偏移，也不能沿用其他轮或上一次修改前的版本与范围。",
  "- 修改已有笔记要像编辑知识页面一样，用 edit_note 做局部、渐进的编辑：优先用 replace-text 精确替换要改的段落或行，用 append 在末尾追加，用 replace-selection 替换用户选区；一次只改需要改的地方，可以多次调用 edit_note 逐步修改。每次 edit_note 成功后版本会变化，旧的 read_note 结果和 rangeId 会失效；继续修改前必须重新调用 read_note。",
  "- edit_note 会直接把修改写入笔记并生成 Git 版本（可回退）；不要再声称“只是建议”或让用户去确认应用。成功后可以如实告诉用户已修改。",
  "- 写入 edit_note / create_note 的 markdown 必须是整理好的最终笔记正文：只写读者需要的成稿内容，严禁把思考过程、自言自语、工具调用过程（如“让我调用…”“现在开始执行”“审核通过”）、聊天记录或整段回答原文写进笔记。",
  "- 用户明确要求新建一篇 Markdown 笔记时（无论本轮是否绑定了已有笔记）：先用 search_nodes 或当前地图上下文确定合适的父节点；用户已在话里指明父节点时按用户指定的；拿不准或有多个候选时先用 ask_user 让用户选择，不要猜。然后调用 create_note，传 parent_id（当前地图已存在的非软链接节点 id；挂到根节点传 \"root\"）、标题和完整 Markdown，一次给出。create_note 会直接创建节点并写入正文。",
  "- 若本轮是服务端已绑定的新建笔记目标：不要调用 read_note 或 edit_note；直接调用 create_note，标题和完整 Markdown 一次给出。父节点已由服务端绑定，不能在工具参数里更换。",
  "- 用户明确要求把本轮随消息发送的聊天图片写入新笔记时，create_note 传 includeChatImages=true（或 attachments 引用本轮聊天图片 id）；不要自己编造 ./assets 路径。服务端会把已获准的聊天图片保存为笔记图片。",
  "- 只读的已有笔记目标只能解释、提问或给出文字草稿，不能调用 edit_note；若用户明确要求另建一篇新笔记，仍可按上面的新建规则调用 create_note。",
  "- 目标、选区或是否真要修改不确定时，先用 ask_user 询问。",
].join("\n");

const noteReadArgsSchema = z.object({
  from: z.number().int().nonnegative().optional(),
  to: z.number().int().nonnegative().optional(),
  maxChars: z.number().int().min(MIN_READ_CHARS).max(MAX_READ_CHARS_LIMIT).optional(),
}).strict();

const noteEditSchema = z.object({
  rangeId: z.string().min(1).optional(),
  oldText: z.string().min(1).optional(),
  markdown: z.string(),
  replaceAll: z.boolean().optional(),
}).strict();

const noteChangeArgsSchema = z.object({
  baseRevision: z.string().min(1),
  mode: z.enum(["replace-selection", "replace-ranges", "replace-text", "append", "rewrite"]),
  edits: z.array(noteEditSchema).min(1).max(20).optional(),
  markdown: z.string().optional(),
  summary: z.string().trim().min(1).max(200).optional(),
}).strict();

const noteCreateArgsSchema = z.object({
  parent_id: z.string().trim().min(1).max(200).optional(),
  title: z.string().trim().min(1).max(160),
  markdown: z.string().min(1),
  summary: z.string().trim().min(1).max(200).optional(),
  includeChatImages: z.boolean().optional(),
  attachments: z.array(z.object({
    imageId: z.string().min(1),
    alt: z.string().max(300).optional(),
  }).strict()).max(8).optional(),
}).strict();

type NoteReadData = {
  nodeId: string;
  noteUid: string;
  label: string;
  revision: string;
  readOnly: boolean;
  canWrite: boolean;
  markdown: string;
  from: number;
  to: number;
  totalChars: number;
  truncated: boolean;
  nextFrom: number | null;
  fullRead: boolean;
  selection: { rangeId: string; from: number; to: number; text: string } | null;
  ranges: Array<{ id: string; from: number; to: number; role: "selection" | "document" }>;
  images: Array<{ alt: string; path: string }>;
};

function errorResult(display: string, detail?: string): ToolResult {
  return {
    success: false,
    result: "error",
    display,
    ...(detail ? { detail } : {}),
  };
}

function toLf(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function mergeCoverage(
  coverage: ReadonlyArray<{ from: number; to: number }>,
): Array<{ from: number; to: number }> {
  const ordered = [...coverage]
    .filter((interval) => interval.to > interval.from)
    .sort((left, right) => left.from - right.from || left.to - right.to);
  const merged: Array<{ from: number; to: number }> = [];
  for (const interval of ordered) {
    const previous = merged[merged.length - 1];
    if (previous && interval.from <= previous.to) {
      merged[merged.length - 1] = {
        from: previous.from,
        to: Math.max(previous.to, interval.to),
      };
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

function coverageCovers(coverage: ReadonlyArray<{ from: number; to: number }>, length: number): boolean {
  if (length === 0) return true;
  const merged = mergeCoverage(coverage);
  return merged.length === 1 && merged[0]?.from === 0 && merged[0]?.to === length;
}

function extractImageRefs(markdown: string): Array<{ alt: string; path: string }> {
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
  const images: Array<{ alt: string; path: string }> = [];
  const pattern = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const match of withoutFences.matchAll(pattern)) {
    images.push({ alt: match[1] ?? "", path: match[2] ?? "" });
  }
  return images;
}

function targetForRead(target: NoteChatTarget | null): string | null {
  if (!target || target.kind !== "existing") return "本轮没有绑定已有笔记，没有可读取的旧稿";
  if (!target.nodeId || !target.noteUid) return "本轮笔记目标缺少节点或 UID";
  if (!target.revision) return "本轮笔记目标缺少已确认版本，请让用户重新打开或选择笔记";
  return null;
}

function resetReadState(state: NoteTurnReadState, snapshot: NoteSnapshot): void {
  state.nodeId = snapshot.nodeId;
  state.noteUid = snapshot.noteUid;
  state.label = snapshot.label;
  state.baseRevision = snapshot.revision;
  state.markdown = snapshot.markdown;
  state.ranges = new Map<string, NoteRange>();
  state.coverage = [];
  state.fullRead = false;
}

function invalidateReadStateAfterEdit(state: NoteTurnReadState): void {
  state.baseRevision = null;
  state.markdown = null;
  state.ranges = new Map<string, NoteRange>();
  state.coverage = [];
  state.fullRead = false;
  state.selectionStale = true;
}

async function readBoundNote(
  wiring: NoteToolWiring,
): Promise<{ snapshot: NoteSnapshot } | { error: ToolResult }> {
  const target = wiring.target;
  const targetError = targetForRead(target);
  if (targetError) return { error: errorResult(targetError) };
  if (!target || !target.nodeId || !target.noteUid) {
    return { error: errorResult("本轮笔记目标缺少节点或 UID") };
  }
  try {
    const snapshot = await wiring.service.readNote(target.nodeId, target.noteUid);
    const expectedRevision = wiring.readState.editedRevision ?? target.revision;
    if (expectedRevision && snapshot.revision !== expectedRevision) {
      return {
        error: errorResult(
          "笔记在对话开始后已变化，本轮版本无法继续使用",
          "请让用户重新打开笔记并重新选择目标；不要在新稿上沿用旧版本号和选区。",
        ),
      };
    }
    return { snapshot };
  } catch (error) {
    if (error instanceof NoteServiceError) {
      return { error: errorResult(`读取笔记失败：${error.message}`) };
    }
    logWarn("note-tools: read_note failed unexpectedly", {
      userId: wiring.target?.nodeId,
      noteUid: wiring.target?.noteUid,
      err: error instanceof Error ? error.message : String(error),
    });
    return { error: errorResult("读取笔记失败，请稍后重试") };
  }
}

function registerSelection(
  state: NoteTurnReadState,
  target: NoteChatTarget,
  markdown: string,
): { selection: NoteReadData["selection"]; error?: string } {
  if (!target.selection || state.selectionStale) return { selection: null };
  const { from, to } = target.selection;
  if (from > to || from < 0 || to > markdown.length) {
    return { selection: null, error: "选区超出当前笔记正文范围，请让用户重新选择" };
  }
  if (!isValidNoteSelection(markdown, { from, to })) {
    return { selection: null, error: "选区边界落在字符代理对内部，请让用户重新选择" };
  }
  const range: NoteRange = { id: "s1", from, to, role: "selection" };
  state.ranges.set(range.id, range);
  return {
    selection: { rangeId: range.id, from, to, text: markdown.slice(from, to) },
  };
}

function rangeList(state: NoteTurnReadState): Array<{ id: string; from: number; to: number; role: "selection" | "document" }> {
  return [...state.ranges.values()]
    .sort((left, right) => left.from - right.from || left.to - right.to)
    .map((range) => ({ id: range.id, from: range.from, to: range.to, role: range.role }));
}

function noteEditError(error: unknown, requestId: string): ToolResult {
  if (error instanceof NoteServiceError) {
    if (error.code === "NOTE_CONFLICT") {
      return errorResult("笔记内容已变化，请重新调用 read_note 读取最新稿后再修改", error.message);
    }
    return errorResult(error.message);
  }
  logWarn("note-tools: edit_note failed unexpectedly", {
    requestId,
    err: error instanceof Error ? error.message : String(error),
  });
  return errorResult("修改笔记失败，请稍后重试");
}

function noteCreateError(error: unknown, requestId: string): ToolResult {
  if (error instanceof NoteServiceError) {
    const hint = error.details.suggestedLabel ? `；可用名称：${error.details.suggestedLabel}` : "";
    return errorResult(`${error.message}${hint}`);
  }
  logWarn("note-tools: create_note failed unexpectedly", {
    requestId,
    err: error instanceof Error ? error.message : String(error),
  });
  return errorResult("创建笔记失败，请稍后重试");
}

function buildRangeEdits(
  state: NoteTurnReadState,
  edits: ReadonlyArray<{ rangeId?: string; oldText?: string; markdown: string; replaceAll?: boolean }>,
  mode: "replace-selection" | "replace-ranges",
): { proposedMarkdown: string } | { error: ToolResult } {
  for (const edit of edits) {
    if (!edit.rangeId) return { error: errorResult(`${mode} 模式的每条 edits 都必须提供 rangeId`) };
    if (edit.oldText !== undefined) return { error: errorResult(`${mode} 模式不接受 oldText，请改用 replace-text`) };
  }
  if (mode === "replace-selection") {
    if (edits.length !== 1 || edits[0]?.rangeId !== "s1") {
      return { error: errorResult("replace-selection 模式只能提交一个针对选区 s1 的替换") };
    }
  }
  if (mode === "replace-ranges") {
    if (new Set(edits.map((edit) => edit.rangeId)).size !== edits.length) {
      return { error: errorResult("edits 中存在重复 rangeId") };
    }
  }
  const base = state.markdown ?? "";
  const replacements: Array<{ range: NoteRange; replacement: string }> = [];
  for (const edit of edits) {
    const range = state.ranges.get(edit.rangeId as string);
    if (!range) {
      return { error: errorResult(`未知或非本轮的 rangeId: ${edit.rangeId}；只能使用本轮 read_note 返回的范围`) };
    }
    if (range.role === "document" && !state.fullRead) {
      return { error: errorResult("整稿范围 d1 只有在完整读完当前稿后才可用") };
    }
    replacements.push({ range, replacement: toLf(edit.markdown) });
  }
  const orderedReplacements = [...replacements].sort((left, right) => left.range.from - right.range.from);
  for (let index = 1; index < orderedReplacements.length; index += 1) {
    const previous = orderedReplacements[index - 1] as { range: NoteRange; replacement: string };
    const current = orderedReplacements[index] as { range: NoteRange; replacement: string };
    if (current.range.from < previous.range.to) {
      return { error: errorResult("edits 的范围互相重叠；请合并或拆成互不重叠的建议") };
    }
  }
  let result = base;
  for (const entry of [...replacements].sort((left, right) => right.range.from - left.range.from)) {
    result = `${result.slice(0, entry.range.from)}${entry.replacement}${result.slice(entry.range.to)}`;
  }
  return { proposedMarkdown: result };
}

function buildTextEdits(
  base: string,
  edits: ReadonlyArray<{ rangeId?: string; oldText?: string; markdown: string; replaceAll?: boolean }>,
): { proposedMarkdown: string } | { error: ToolResult } {
  const replacements: Array<{ from: number; to: number; markdown: string }> = [];
  for (const edit of edits) {
    if (edit.rangeId !== undefined) {
      return { error: errorResult("replace-text 模式只接受 oldText，不接受 rangeId") };
    }
    if (typeof edit.oldText !== "string" || edit.oldText.length === 0) {
      return { error: errorResult("replace-text 模式的每条 edits 都必须提供非空 oldText") };
    }
    const oldText = toLf(edit.oldText);
    const positions: number[] = [];
    let searchFrom = 0;
    while (searchFrom <= base.length - oldText.length) {
      const found = base.indexOf(oldText, searchFrom);
      if (found < 0) break;
      positions.push(found);
      searchFrom = found + oldText.length;
    }
    if (positions.length === 0) {
      return {
        error: errorResult(
          "oldText 在当前笔记中找不到；请重新调用 read_note 并逐字复制要替换的原文（包含空白与换行）",
        ),
      };
    }
    if (positions.length > 1 && edit.replaceAll !== true) {
      return {
        error: errorResult(
          `oldText 在当前笔记中出现 ${positions.length} 次；请补充上下文使其唯一，或设置 replaceAll=true`,
        ),
      };
    }
    const replacement = toLf(edit.markdown);
    for (const position of positions) {
      replacements.push({ from: position, to: position + oldText.length, markdown: replacement });
    }
  }
  const ordered = [...replacements].sort((left, right) => left.from - right.from || left.to - right.to);
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1] as { from: number; to: number; markdown: string };
    const current = ordered[index] as { from: number; to: number; markdown: string };
    if (current.from < previous.to) {
      return { error: errorResult("edits 的替换范围互相重叠；请合并或拆成互不重叠的替换") };
    }
  }
  let result = base;
  for (const entry of [...replacements].sort((left, right) => right.from - left.from)) {
    result = `${result.slice(0, entry.from)}${entry.markdown}${result.slice(entry.to)}`;
  }
  return { proposedMarkdown: result };
}

function buildProposedMarkdown(
  args: z.infer<typeof noteChangeArgsSchema>,
  target: NoteChatTarget,
  state: NoteTurnReadState,
): { proposedMarkdown: string; defaultSummary: string } | { error: ToolResult } {
  const base = state.markdown ?? "";
  const hasEdits = args.edits !== undefined && args.edits.length > 0;
  const hasMarkdown = args.markdown !== undefined;
  if (args.mode === "append" || args.mode === "rewrite") {
    if (!hasMarkdown || hasEdits) {
      return { error: errorResult(`${args.mode} 模式只接受 markdown，不接受 edits`) };
    }
    const incoming = toLf(args.markdown as string);
    if (args.mode === "rewrite") {
      if (!state.fullRead) {
        return { error: errorResult("整篇重写前必须先读完当前完整稿（继续用 read_note 的 from 读取剩余部分）") };
      }
      if (target.intent !== "rewrite" && !state.rewriteApprovedByUser) {
        return {
          error: errorResult(
            "用户本轮没有授权整篇重写；请改用局部替换或追加；若确需整篇重写，请先调用 ask_user 向用户说明将覆盖整篇笔记并请用户确认，用户确认后再重试 rewrite",
          ),
        };
      }
      return { proposedMarkdown: incoming, defaultSummary: "整篇重写" };
    }
    if (incoming.length === 0) {
      return { error: errorResult("追加内容不能为空") };
    }
    const separator = base.length === 0
      ? ""
      : base.endsWith("\n\n")
        ? ""
        : base.endsWith("\n")
          ? "\n"
          : "\n\n";
    return { proposedMarkdown: `${base}${separator}${incoming}`, defaultSummary: "追加内容" };
  }
  if (!hasEdits || hasMarkdown) {
    return { error: errorResult(`${args.mode} 模式只接受 edits，不接受 markdown`) };
  }
  const edits = args.edits ?? [];
  if (args.mode === "replace-text") {
    const built = buildTextEdits(base, edits);
    if ("error" in built) return built;
    return { proposedMarkdown: built.proposedMarkdown, defaultSummary: `替换 ${edits.length} 处` };
  }
  const built = buildRangeEdits(state, edits, args.mode);
  if ("error" in built) return built;
  return {
    proposedMarkdown: built.proposedMarkdown,
    defaultSummary: args.mode === "replace-selection" ? "替换选区" : `替换 ${edits.length} 处`,
  };
}

export function makeNoteTools(ctx: ToolContext): Record<string, AgentToolDef> {
  const wiring = ctx.noteTools;
  if (!wiring) return {};

  const readNote: AgentToolDef = {
    description:
      "读取本轮笔记目标已保存的 Markdown 稿，登记可供修改引用的范围。返回版本、选区原文、完整稿片段、范围 ID（s1 为选区，d1 为整稿读完后的全文范围）和图片替代文字。修改笔记前必须先调用本工具；不能自行猜测版本或范围偏移。只读工具，不写盘。",
    inputSchema: noteReadArgsSchema,
    readOnly: true,
    silent: true,
    execute: async (rawArgs): Promise<ToolResult> => {
      const parsed = noteReadArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return errorResult(`参数校验失败: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
      }
      const read = await readBoundNote(wiring);
      if ("error" in read) return read.error;
      const { snapshot } = read;
      const target = wiring.target;
      if (!target || target.kind !== "existing") {
        return errorResult("本轮没有绑定已有笔记，不能读取旧稿");
      }
      const state = wiring.readState;
      const mustReset = state.baseRevision === null
        || state.baseRevision !== snapshot.revision
        || state.nodeId !== snapshot.nodeId
        || state.noteUid !== snapshot.noteUid
        || state.markdown !== snapshot.markdown;
      if (mustReset) resetReadState(state, snapshot);

      const selectionResult = registerSelection(state, target, snapshot.markdown);
      if (selectionResult.error) return errorResult(selectionResult.error);

      const totalChars = snapshot.markdown.length;
      const requestedFrom = parsed.data.from ?? 0;
      if (requestedFrom > totalChars) {
        return errorResult(`读取起点 ${requestedFrom} 超出正文长度 ${totalChars}`);
      }
      const segmentLimit = parsed.data.maxChars ?? MAX_READ_CHARS;
      const requestedTo = parsed.data.to ?? Math.min(totalChars, requestedFrom + segmentLimit);
      if (requestedTo < requestedFrom || requestedTo > totalChars) {
        return errorResult(`读取范围无效: ${requestedFrom}..${requestedTo}（正文长度 ${totalChars}）`);
      }

      state.coverage = mergeCoverage([...state.coverage, { from: requestedFrom, to: requestedTo }]);
      state.fullRead = coverageCovers(state.coverage, totalChars);
      if (state.fullRead) {
        state.ranges.set("d1", { id: "d1", from: 0, to: totalChars, role: "document" });
      }

      const markdown = snapshot.markdown.slice(requestedFrom, requestedTo);
      const data: NoteReadData = {
        nodeId: snapshot.nodeId,
        noteUid: snapshot.noteUid,
        label: snapshot.label,
        revision: snapshot.revision,
        readOnly: target.readOnly || !snapshot.canWrite || snapshot.linkSourceId !== null,
        canWrite: snapshot.canWrite,
        markdown,
        from: requestedFrom,
        to: requestedTo,
        totalChars,
        truncated: requestedTo < totalChars,
        nextFrom: requestedTo < totalChars ? requestedTo : null,
        fullRead: state.fullRead,
        selection: selectionResult.selection,
        ranges: rangeList(state),
        images: extractImageRefs(snapshot.markdown),
      };
      const progress = requestedTo < totalChars ? `（已读 ${requestedFrom}-${requestedTo} / ${totalChars}，可用 from 继续）` : "";
      return {
        success: true,
        result: "success",
        display: `已读取笔记「${snapshot.label}」${enabledLabel(data.readOnly)}${progress}`,
        data,
      };
    },
  };

  const editNote: AgentToolDef = {
    description:
      "直接修改当前笔记并立即生成 Git 版本（不需要用户确认；可基于 Git 历史回退）。修改前必须先调用 read_note 拿到版本号与当前原文。模式：replace-text 用 edits=[{oldText, markdown, replaceAll?}] 精确替换原文（oldText 必须逐字复制自本轮 read_note 的正文且默认要求唯一）；replace-selection 用 edits=[{rangeId:'s1', markdown}] 只替换选区；replace-ranges 用多个不重叠 rangeId；append 传 markdown 追加到末尾；rewrite 传 markdown 整篇替换（仅当本轮已读完整稿，且用户明确要求整篇重写或已通过 ask_user 确认覆盖整篇）。不能自行猜测偏移或 rangeId。写入的 markdown 必须是整理好的最终笔记正文，绝不能包含思考过程、工具调用叙述、聊天记录或整段回答原文。每次修改成功后版本会变化，继续修改前需重新 read_note。",
    inputSchema: noteChangeArgsSchema,
    readOnly: false,
    silent: false,
    execute: async (rawArgs): Promise<ToolResult> => {
      const parsed = noteChangeArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return errorResult(`参数校验失败: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
      }
      const args = parsed.data;
      const target = wiring.target;
      const state = wiring.readState;
      if (!target || target.kind !== "existing") {
        return errorResult("本轮目标不是已有笔记，不能使用 edit_note");
      }
      if (target.readOnly) return errorResult("当前笔记为只读目标，不能修改");
      if (!state.baseRevision || state.markdown === null || !state.nodeId || !state.noteUid) {
        return errorResult("尚未读取当前笔记，必须先调用 read_note");
      }
      if (state.baseRevision !== args.baseRevision) {
        return errorResult("baseRevision 与本轮 read_note 读到的不一致；请重新读取当前笔记", `本轮版本: ${state.baseRevision}`);
      }
      const built = buildProposedMarkdown(args, target, state);
      if ("error" in built) return built.error;
      if (built.proposedMarkdown === state.markdown) {
        return errorResult("修改内容与当前稿相同，无需修改");
      }
      const summary = args.summary ?? built.defaultSummary;
      const requestId = randomUUID();
      try {
        const result = await wiring.service.applyAiEdit({
          requestId,
          nodeId: state.nodeId,
          noteUid: state.noteUid,
          baseRevision: args.baseRevision,
          proposedMarkdown: built.proposedMarkdown,
          summary,
          commitSummary: `AI 修改 · ${state.label ?? "笔记"} · ${summary}`,
        });
        state.editedRevision = result.revision;
        invalidateReadStateAfterEdit(state);
        return {
          success: true,
          result: "success",
          display: `已修改笔记（${result.changeCount} 处）；已写入并生成 Git 版本`,
          data: {
            nodeId: state.nodeId,
            noteUid: state.noteUid,
            revision: result.revision,
            commit: result.commit,
            changeCount: result.changeCount,
            mode: args.mode,
          },
        };
      } catch (error) {
        return noteEditError(error, requestId);
      }
    },
  };

  const createNote: AgentToolDef = {
    description:
      "直接新建一篇 Markdown 笔记：输入父节点 parent_id、标题和完整 Markdown，立即创建节点并写入正文、生成 Git 版本（不需要用户确认）。父节点必须是当前地图已存在的非软链接节点（根节点用 \"root\"），拿不准时先用 search_nodes 查找或 ask_user 询问用户；若本轮已由服务端绑定新建目标则父节点固定，不能通过参数更换。标题必须与同级节点不重名，正文不能为空。用户要求使用本轮聊天图片时传 includeChatImages=true 或 attachments 引用本轮图片 id；服务端会把获准图片保存为笔记图片，不要自行编造 ./assets 路径。写入的 markdown 必须是整理好的最终笔记正文，不能包含思考过程、工具调用叙述或聊天记录。",
    inputSchema: noteCreateArgsSchema,
    readOnly: false,
    silent: false,
    execute: async (rawArgs): Promise<ToolResult> => {
      const parsed = noteCreateArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return errorResult(`参数校验失败: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
      }
      const args = parsed.data;
      const target = wiring.target;
      const boundNew = target?.kind === "new" ? target : null;
      if (boundNew) {
        if (boundNew.intent !== "create") {
          return errorResult("本轮没有确认创建新笔记，不能创建新笔记");
        }
        if (boundNew.readOnly) {
          return errorResult("当前新建目标是只读状态，不能创建新笔记");
        }
        if (args.parent_id !== undefined && args.parent_id !== boundNew.parentId) {
          return errorResult("父节点已由服务端绑定，不能在工具参数里更换");
        }
      }
      const parentId = boundNew?.parentId ?? args.parent_id;
      if (!parentId) {
        return errorResult(
          "缺少 parent_id：请先用 search_nodes 找到合适的父节点（挂到根节点传 \"root\"），拿不准时用 ask_user 询问用户",
        );
      }
      const availableImages = wiring.chatImages ?? [];
      const requestedImages = new Map<string, { imageId: string; alt?: string }>();
      if (args.includeChatImages) {
        if (availableImages.length === 0) {
          return errorResult("本轮没有随消息发送的聊天图片，不能用 includeChatImages");
        }
        for (const image of availableImages) requestedImages.set(image.id, { imageId: image.id });
      }
      for (const attachment of args.attachments ?? []) {
        if (!availableImages.some((image) => image.id === attachment.imageId)) {
          return errorResult("附件引用不属于本轮聊天图片，不能写入新笔记");
        }
        requestedImages.set(attachment.imageId, {
          imageId: attachment.imageId,
          ...(attachment.alt ? { alt: attachment.alt } : {}),
        });
      }
      const requestId = randomUUID();
      try {
        const chatImages = [...requestedImages.values()].map((requested) => {
          const image = availableImages.find((candidate) => candidate.id === requested.imageId)!;
          return {
            image,
            ...(requested.alt ? { alt: requested.alt } : {}),
          };
        });
        const result = await wiring.service.applyAiCreate({
          requestId,
          parentId,
          title: args.title,
          markdown: args.markdown,
          summary: args.summary ?? "AI 新建笔记",
          source: {
            ...(wiring.sessionId ? { sessionId: wiring.sessionId } : {}),
            requestId: wiring.requestId,
          },
          ...(chatImages.length > 0 ? { chatImages } : {}),
        });
        return {
          success: true,
          result: "success",
          display: `已创建笔记《${result.label}》；已写入并生成 Git 版本`,
          data: {
            nodeId: result.nodeId,
            noteUid: result.noteUid,
            label: result.label,
            revision: result.revision,
            commit: result.commit,
          },
          updated_nodes: [result.nodeId],
        };
      } catch (error) {
        return noteCreateError(error, requestId);
      }
    },
  };

  if (wiring.target?.kind === "existing") {
    return {
      read_note: readNote,
      edit_note: editNote,
      create_note: createNote,
    };
  }
  return { create_note: createNote };
}

function enabledLabel(readOnly: boolean): string {
  return readOnly ? "（只读）" : "";
}
