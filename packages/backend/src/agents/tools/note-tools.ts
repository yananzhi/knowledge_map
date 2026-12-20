/**
 * Chat tools for Markdown notes.
 *
 * read_note only reads the bound target and registers referencable ranges.
 * propose_note_change and propose_note_create only write runtime proposals;
 * they never write note.md, Git, or map.json. Publication/commit happens later
 * in NoteService.apply after the chat turn has released the map write lock.
 */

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
  "- 普通提问只回答，不调用 propose_note_change 或 propose_note_create；只有用户明确要求修改、追加、重写或新建笔记时才生成建议。普通知识点/HTML 页面的新建仍用 create_node，不要用 propose_note_create 代替。",
  "- 目标是已有笔记时：修改前必须先调用 read_note，记下返回的版本号；propose_note_change 只能引用本轮 read_note 返回的 rangeId（s1 为选区，d1 仅在读完整稿后可引用），不能自行猜测字节偏移或沿用其他轮的范围。",
  "- 用户明确要求新建一篇 Markdown 笔记时（无论本轮是否绑定了已有笔记）：先用 search_nodes 或当前地图上下文确定合适的父节点；用户已在话里指明父节点时按用户指定的；拿不准或有多个候选时先用 ask_user 让用户选择，不要猜。然后调用 propose_note_create，传 parent_id（当前地图已存在的非软链接节点 id；挂到根节点传 \"root\"）、标题和完整 Markdown，一次给出。父节点和标题都会在建议卡片中展示，用户确认后才真正创建。",
  "- 若本轮是服务端已绑定的新建笔记目标：不要调用 read_note 或 propose_note_change；直接调用 propose_note_create，标题和完整 Markdown 一次给出。父节点已由服务端绑定，不能在工具参数里更换。",
  "- 用户明确要求把本轮随消息发送的聊天图片写入新笔记时，propose_note_create 传 includeChatImages=true（或 attachments 引用本轮聊天图片 id）；不要自己编造 ./assets 路径。服务端会把已获准的聊天图片保存为笔记图片。",
  "- propose_note_change 与 propose_note_create 都只登记待应用建议；新建建议不会先创建空节点，两个工具都不会写入 note.md、Git 或地图。不要在回复中声称已经保存、创建或修改成功。是否应用由界面在本轮聊天结束并释放地图写锁后核对。",
  "- 只读的已有笔记目标只能解释、提问或给出文字草稿，不能生成对它的修改建议；若用户明确要求另建一篇新笔记，仍可按上面的新建规则调用 propose_note_create。",
  "- 不能通过通用 create_node、update_node / edit_html 等 HTML 工具改写或代建笔记；目标、选区或是否真要修改不确定时，先用 ask_user 询问。",
].join("\n");

const noteReadArgsSchema = z.object({
  from: z.number().int().nonnegative().optional(),
  to: z.number().int().nonnegative().optional(),
  maxChars: z.number().int().min(MIN_READ_CHARS).max(MAX_READ_CHARS_LIMIT).optional(),
}).strict();

const noteEditSchema = z.object({
  rangeId: z.string().min(1),
  markdown: z.string(),
}).strict();

const noteChangeArgsSchema = z.object({
  baseRevision: z.string().min(1),
  mode: z.enum(["replace-selection", "replace-ranges", "append", "rewrite"]),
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
  state.baseRevision = snapshot.revision;
  state.markdown = snapshot.markdown;
  state.ranges = new Map<string, NoteRange>();
  state.coverage = [];
  state.fullRead = false;
}

async function readBoundNote(wiring: NoteToolWiring): Promise<{ snapshot: NoteSnapshot } | { error: ToolResult }> {
  const target = wiring.target;
  const targetError = targetForRead(target);
  if (targetError) return { error: errorResult(targetError) };
  if (!target || !target.nodeId || !target.noteUid) {
    return { error: errorResult("本轮笔记目标缺少节点或 UID") };
  }
  try {
    const snapshot = await wiring.service.readNote(target.nodeId, target.noteUid);
    if (target.revision && snapshot.revision !== target.revision) {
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
      userId: wiring.target.nodeId,
      noteUid: wiring.target.noteUid,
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
  if (!target.selection) return { selection: null };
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

function proposalSource(wiring: NoteToolWiring): { sessionId?: string; requestId: string } {
  return {
    ...(wiring.sessionId ? { sessionId: wiring.sessionId } : {}),
    requestId: wiring.requestId,
  };
}

function noteError(error: unknown): ToolResult {
  if (error instanceof NoteServiceError) {
    return errorResult(error.message);
  }
  logWarn("note-tools: proposal call failed unexpectedly", {
    err: error instanceof Error ? error.message : String(error),
  });
  return errorResult("生成笔记建议失败，请稍后重试");
}

export function makeNoteTools(ctx: ToolContext): Record<string, AgentToolDef> {
  const wiring = ctx.noteTools;
  if (!wiring) return {};

  const readNote: AgentToolDef = {
    description:
      "读取本轮笔记目标已保存的 Markdown 稿，登记可供修改引用的范围。返回版本、选区原文、完整稿片段、范围 ID（s1 为区里选区，d1 为整稿读完后的全文范围）和图片替代文字。修改笔记前必须先调用本工具；不能自行猜测版本或范围偏移。只读工具，不写盘。",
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
      const mustReset = state.baseRevision !== snapshot.revision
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

  const proposeChange: AgentToolDef = {
    description:
      "基于本轮 read_note 读到的版本，为当前笔记生成一个修改建议。只登记不写盘的 proposal，不修改 note.md、不写 Git；禁止声称已保存。模式：replace-selection 用 edits=[{rangeId:'s1', markdown}] 只替换选区；replace-ranges 用多个不重叠 rangeId; append 传 markdown 追加到末尾；rewrite 传 markdown 整篇替换，仅当用户明确要求整篇重写且本轮已读完整稿时可用。不能自行传字节偏移或扩大选区。",
    inputSchema: noteChangeArgsSchema,
    readOnly: true,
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
        return errorResult("本轮目标不是已有笔记，不能使用 propose_note_change");
      }
      if (target.readOnly) return errorResult("当前笔记为只读目标，不能生成原地修改建议");
      if (!state.baseRevision || state.markdown === null || !state.nodeId || !state.noteUid) {
        return errorResult("尚未读取当前笔记，必须先调用 read_note");
      }
      if (state.baseRevision !== args.baseRevision) {
        return errorResult("baseRevision 与本轮 read_note 读到的不一致；请重新读取当前笔记", `本轮版本: ${state.baseRevision}`);
      }
      const base = state.markdown;
      const hasEdits = args.edits !== undefined && args.edits.length > 0;
      const hasMarkdown = args.markdown !== undefined;
      let proposedMarkdown: string;
      if (args.mode === "append" || args.mode === "rewrite") {
        if (!hasMarkdown || hasEdits) {
          return errorResult(`${args.mode} 模式只接受 markdown，不接受 edits`);
        }
        const incoming = toLf(args.markdown as string);
        if (incoming.length === 0) {
          return errorResult("生成稿为空且与当前稿没有差异");
        }
        if (args.mode === "rewrite") {
          if (!state.fullRead) {
            return errorResult("整篇重写前必须先读完当前完整稿（继续用 read_note 的 from 读取剩余部分）");
          }
          if (target.intent !== "rewrite") {
            return errorResult("用户本轮没有授权整篇重写；请改用局部范围替换，或请用户明确要求整篇重写");
          }
          proposedMarkdown = incoming;
        } else {
          const separator = base.length === 0
            ? ""
            : base.endsWith("\n\n")
              ? ""
              : base.endsWith("\n")
                ? "\n"
                : "\n\n";
          proposedMarkdown = `${base}${separator}${incoming}`;
        }
      } else {
        if (!hasEdits || hasMarkdown) {
          return errorResult(`${args.mode} 模式只接受 edits=[{rangeId, markdown}]，不接受 markdown`);
        }
        const edits = args.edits ?? [];
        if (args.mode === "replace-selection") {
          if (edits.length !== 1 || edits[0]?.rangeId !== "s1") {
            return errorResult("replace-selection 模式只能提交一个针对选区 s1 的替换");
          }
        }
        if (args.mode === "replace-ranges") {
          if (new Set(edits.map((edit) => edit.rangeId)).size !== edits.length) {
            return errorResult("edits 中存在重复 rangeId");
          }
        }
        const replacements: Array<{ range: NoteRange; replacement: string }> = [];
        for (const edit of edits) {
          const range = state.ranges.get(edit.rangeId);
          if (!range) {
            return errorResult(`未知或非本轮的 rangeId: ${edit.rangeId}；只能使用 read_note 返回的范围`);
          }
          if (range.role === "document" && !state.fullRead) {
            return errorResult("整稿范围 d1 只有在完整读完当前稿后才可用");
          }
          replacements.push({ range, replacement: toLf(edit.markdown) });
        }
        const orderedReplacements = [...replacements].sort((left, right) => left.range.from - right.range.from);
        for (let index = 1; index < orderedReplacements.length; index += 1) {
          const previous = orderedReplacements[index - 1] as { range: NoteRange; replacement: string };
          const current = orderedReplacements[index] as { range: NoteRange; replacement: string };
          if (current.range.from < previous.range.to) {
            return errorResult("edits 的范围互相重叠；请合并或拆成互不重叠的建议");
          }
        }
        let result = base;
        for (const entry of [...replacements].sort((left, right) => right.range.from - left.range.from)) {
          result = `${result.slice(0, entry.range.from)}${entry.replacement}${result.slice(entry.range.to)}`;
        }
        proposedMarkdown = result;
      }
      if (proposedMarkdown === base) {
        return errorResult("建议内容与当前稿相同，无需生成修改建议");
      }
      try {
        const proposal = await wiring.service.createChangeProposal({
          nodeId: state.nodeId,
          noteUid: state.noteUid,
          baseRevision: args.baseRevision,
          proposedMarkdown,
          summary: args.summary ?? (args.mode === "rewrite"
            ? "整篇重写"
            : args.mode === "append"
              ? "追加内容"
              : args.mode === "replace-selection"
                ? "替换选区"
                : `替换 ${args.edits?.length ?? 0} 处`),
          source: proposalSource(wiring),
        });
        wiring.createdProposalIds.push(proposal.proposalId);
        return {
          success: true,
          result: "success",
          display: `已生成修改建议（${proposal.changeCount} 处）；尚未写入笔记，本轮聊天结束后由界面核对应用`,
          data: {
            noteProposal: {
              proposalId: proposal.proposalId,
              kind: proposal.kind,
              changeCount: proposal.changeCount,
            },
            mode: args.mode,
          },
        };
      } catch (error) {
        return noteError(error);
      }
    },
  };

  const proposeCreate: AgentToolDef = {
    description:
      "登记一个新建 Markdown 笔记的建议，输入父节点 parent_id、标题和完整 Markdown。只登记 proposal，不创建空节点、不修改 map.json、Git 或 note.md；父节点必须是当前地图已存在的非软链接节点（根节点用 \"root\"），拿不准时先用 search_nodes 查找或 ask_user 询问用户；若本轮已由服务端绑定新建目标则父节点固定，不能通过参数更换。标题必须与同级节点不重名，正文不能为空。用户要求使用本轮聊天图片时传 includeChatImages=true 或 attachments 引用本轮图片 id；服务端会把获准图片保存为笔记图片，不要自行编造 ./assets 路径。",
    inputSchema: noteCreateArgsSchema,
    readOnly: true,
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
          return errorResult("本轮没有确认创建新笔记，不能生成新建建议");
        }
        if (boundNew.readOnly) {
          return errorResult("当前新建目标是只读状态，不能生成新建建议");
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
      try {
        const chatImages = [...requestedImages.values()].map((requested) => {
          const image = availableImages.find((candidate) => candidate.id === requested.imageId)!;
          return {
            image,
            ...(requested.alt ? { alt: requested.alt } : {}),
          };
        });
        const proposal = await wiring.service.createNewNoteProposal({
          parentId,
          title: args.title,
          markdown: args.markdown,
          requestId: wiring.requestId,
          ...(args.summary ? { summary: args.summary } : {}),
          source: proposalSource(wiring),
          ...(chatImages.length > 0 ? { chatImages } : {}),
        });
        wiring.createdProposalIds.push(proposal.proposalId);
        return {
          success: true,
          result: "success",
          display: chatImages.length > 0
            ? `已生成新建笔记建议（含 ${chatImages.length} 张聊天图片）；尚未创建节点或写入地图，本轮聊天结束后由界面核对应用`
            : "已生成新建笔记建议；尚未创建节点或写入地图，本轮聊天结束后由界面核对应用",
          data: {
            noteProposal: {
              proposalId: proposal.proposalId,
              kind: proposal.kind,
              changeCount: proposal.changeCount,
            },
            title: proposal.title,
            parentId: proposal.parentId,
          },
        };
      } catch (error) {
        return noteError(error);
      }
    },
  };

  if (wiring.target?.kind === "existing") {
    return {
      read_note: readNote,
      propose_note_change: proposeChange,
      propose_note_create: proposeCreate,
    };
  }
  return { propose_note_create: proposeCreate };
}

function enabledLabel(readOnly: boolean): string {
  return readOnly ? "（只读）" : "";
}
