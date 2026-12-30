import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import { Schema } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { OutlineTool } from "./OutlineTool.js";
import type { NoteEditor } from "./note-editor-schema.js";

const NOTE_UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";

const apiMocks = vi.hoisted(() => ({
  apiGetNoteOutlineState: vi.fn(),
  apiPutNoteOutlineState: vi.fn(),
}));

vi.mock("../../../services/api/index.js", () => ({
  apiGetNoteOutlineState: apiMocks.apiGetNoteOutlineState,
  apiPutNoteOutlineState: apiMocks.apiPutNoteOutlineState,
}));

const testSchema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      group: "block",
      content: "inline*",
      parseDOM: [{ tag: "p" }],
      toDOM: () => ["p", 0],
    },
    heading: {
      group: "block",
      content: "inline*",
      attrs: { level: { default: 1 }, id: { default: null } },
      parseDOM: [],
      toDOM: (node) => [`h${String(node.attrs.level)}`, 0],
    },
    text: { group: "inline" },
  },
});

type TestBlock =
  | { readonly kind: "h"; readonly level: number; readonly text: string; readonly id?: string }
  | { readonly kind: "p"; readonly text: string };

const MIXED: readonly TestBlock[] = [
  { kind: "h", level: 1, text: "根A", id: "root-a" },
  { kind: "p", text: "正文A" },
  { kind: "h", level: 2, text: "节A1", id: "sec-a1" },
  { kind: "p", text: "正文A1" },
  { kind: "h", level: 3, text: "小节A1a", id: "sub-a1a" },
  { kind: "p", text: "正文A1a" },
  { kind: "h", level: 4, text: "细A1a", id: "leaf-a1a" },
  { kind: "p", text: "正文细" },
  { kind: "h", level: 2, text: "节A2", id: "sec-a2" },
  { kind: "p", text: "正文A2" },
  { kind: "h", level: 3, text: "小节A2a", id: "sub-a2a" },
  { kind: "h", level: 1, text: "根B", id: "root-b" },
  { kind: "p", text: "正文B" },
  { kind: "h", level: 2, text: "节B1", id: "sec-b1" },
];

interface BlockPosition {
  readonly pos: number;
  readonly nodeSize: number;
}

function buildDoc(blocks: readonly TestBlock[]) {
  let headingSeq = 0;
  const children = blocks.map((block) => {
    if (block.kind === "h") {
      headingSeq += 1;
      return testSchema.node(
        "heading",
        { level: block.level, id: block.id ?? `heading-${headingSeq}` },
        block.text ? [testSchema.text(block.text)] : [],
      );
    }
    return testSchema.node("paragraph", null, block.text ? [testSchema.text(block.text)] : []);
  });
  const doc = testSchema.node("doc", null, children);
  const positions = new Map<string, BlockPosition>();
  doc.descendants((node, pos) => {
    if (node.isTextblock) positions.set(node.textContent, { pos, nodeSize: node.nodeSize });
    return !node.isTextblock;
  });
  return { doc, positions };
}

function createFakeEditor(blocks: readonly TestBlock[], editable = true) {
  const built = buildDoc(blocks);
  let state = EditorState.create({ doc: built.doc, selection: TextSelection.atStart(built.doc) });
  let isEditable = editable;
  const listeners = new Set<() => void>();
  const elements = new Map<number, HTMLElement>();
  const populateElements = (doc: typeof built.doc): void => {
    elements.clear();
    doc.descendants((node, pos) => {
      if (node.type.name === "heading") {
        elements.set(pos, document.createElement(`h${String(node.attrs.level)}`));
      }
      return !node.isTextblock;
    });
  };
  populateElements(built.doc);
  const dispatchSpy = vi.fn();
  const view = {
    nodeDOM: (pos: number) => elements.get(pos) ?? null,
    dispatch: (tr: { apply?: unknown }) => {
      dispatchSpy(tr);
      state = state.apply(tr as never);
    },
  };
  const editor = {
    get prosemirrorState() {
      return state;
    },
    get prosemirrorView() {
      return view;
    },
    get isEditable() {
      return isEditable;
    },
    set isEditable(value: boolean) {
      isEditable = value;
    },
    focus: vi.fn(),
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const replaceBlocks = (next: readonly TestBlock[]) => {
    const rebuilt = buildDoc(next);
    state = EditorState.create({ doc: rebuilt.doc, selection: TextSelection.atStart(rebuilt.doc) });
    populateElements(rebuilt.doc);
    for (const listener of listeners) listener();
  };
  return {
    editor: editor as unknown as NoteEditor,
    positions: built.positions,
    dispatchSpy,
    replaceBlocks,
    setSelection: (pos: number) => {
      state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, pos)));
    },
  };
}

async function renderOutline(
  blocks: readonly TestBlock[] = MIXED,
  options: { readonly editable?: boolean; readonly persisted?: boolean; readonly collapsedKeys?: readonly string[] } = {},
) {
  const fake = createFakeEditor(blocks, options.editable ?? true);
  const persisted = options.persisted ?? true;
  apiMocks.apiGetNoteOutlineState.mockResolvedValue({ collapsedKeys: options.collapsedKeys ?? [] });
  render(
    persisted
      ? <OutlineTool editor={fake.editor} userId="u1" noteUid={NOTE_UID} />
      : <OutlineTool editor={fake.editor} />,
  );
  if (persisted) {
    await waitFor(() => expect(apiMocks.apiGetNoteOutlineState).toHaveBeenCalledWith("u1", NOTE_UID));
  }
  await screen.findByRole("button", { name: "收缩至一级" });
  return fake;
}

function rowKeyOf(text: string): string {
  const button = screen.getByRole("button", { name: text });
  const row = button.closest("[data-outline-key]");
  const key = row?.getAttribute("data-outline-key");
  if (!key) throw new Error(`no row key for ${text}`);
  return key;
}

const OUTLINE_WIDTH_KEY = "knowledge-world:note-outline-width";

class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 0;
  }
}

beforeAll(() => {
  if (typeof window.PointerEvent === "undefined") {
    Object.defineProperty(window, "PointerEvent", {
      value: TestPointerEvent,
      configurable: true,
      writable: true,
    });
  }
});

beforeEach(() => {
  localStorage.clear();
  apiMocks.apiGetNoteOutlineState.mockReset().mockResolvedValue({ collapsedKeys: [] });
  apiMocks.apiPutNoteOutlineState.mockReset().mockResolvedValue({ collapsedKeys: [] });
  vi.mocked(Element.prototype.scrollIntoView).mockClear();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("OutlineTool layout and per-item controls", () => {
  it("renders top action buttons and per-item controls always visible, leaves have no controls", async () => {
    await renderOutline();
    for (const name of ["收缩至一级", "收缩至二级", "收缩至三级", "全部展开", "定位到当前焦点"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
    expect(screen.getByRole("button", { name: "折叠：根A" })).toBeVisible();
    expect(screen.getByRole("button", { name: "只展开下一级：根A" })).toBeVisible();
    expect(screen.getByRole("button", { name: "全部展开：根A" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "折叠：细A1a" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "只展开下一级：细A1a" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "全部展开：细A1a" })).not.toBeInTheDocument();
  });

  it("renders icon-only controls and exposes explanatory tooltips on hover/focus", async () => {
    await renderOutline();
    for (const name of ["定位到当前焦点", "收缩至一级", "收缩至二级", "收缩至三级", "全部展开"]) {
      const button = screen.getByRole("button", { name });
      expect(button.querySelector("svg")).not.toBeNull();
      expect(button).toHaveTextContent("");
    }
    const next = screen.getByRole("button", { name: "只展开下一级：根A" });
    expect(next.querySelector("svg")).not.toBeNull();
    expect(next).toHaveTextContent("");
    expect(next).toBeDisabled();
    const expandAllItem = screen.getByRole("button", { name: "全部展开：根A" });
    expect(expandAllItem.querySelector("svg")).not.toBeNull();
    expect(expandAllItem).toHaveTextContent("");

    const collapse1 = screen.getByRole("button", { name: "收缩至一级" });
    fireEvent.mouseOver(collapse1);
    expect(screen.getByRole("tooltip")).toHaveTextContent("收缩至一级");
    fireEvent.mouseOut(collapse1);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    fireEvent.focus(collapse1);
    expect(screen.getByRole("tooltip")).toHaveTextContent("收缩至一级");
    fireEvent.blur(collapse1);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    fireEvent.mouseOver(next);
    expect(screen.getByRole("tooltip")).toHaveTextContent("只展开下一级：根A");
  });

  it("collapse arrow hides whole subtree and preserves inner collapse states when parents reopen", async () => {
    await renderOutline();
    fireEvent.click(screen.getByRole("button", { name: "折叠：节A1" }));
    expect(screen.queryByRole("button", { name: "小节A1a" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "细A1a" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "折叠：根A" }));
    expect(screen.queryByRole("button", { name: "节A1" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "节A2" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "展开：根A" }));
    expect(screen.getByRole("button", { name: "节A1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "节A2" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "小节A1a" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "展开：节A1" }));
    expect(screen.getByRole("button", { name: "小节A1a" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "细A1a" })).toBeInTheDocument();
  });

  it("expand-next-level reveals one layer only and disables when already expanded", async () => {
    await renderOutline();
    expect(screen.getByRole("button", { name: "只展开下一级：根A" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "收缩至一级" }));
    const next = screen.getByRole("button", { name: "只展开下一级：根A" });
    expect(next).toBeEnabled();
    fireEvent.click(next);
    expect(screen.getByRole("button", { name: "节A1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "节A2" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "小节A1a" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "只展开下一级：根A" })).toBeDisabled();
  });

  it("expand-all on a single item recursively opens its whole subtree but not sibling subtrees", async () => {
    await renderOutline();
    fireEvent.click(screen.getByRole("button", { name: "收缩至一级" }));
    fireEvent.click(screen.getByRole("button", { name: "全部展开：根A" }));
    expect(screen.getByRole("button", { name: "小节A1a" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "细A1a" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "节B1" })).not.toBeInTheDocument();
  });
});

describe("OutlineTool top action buttons", () => {
  it("collapses by absolute level, expands all, and stays stateless (no highlight/aria state)", async () => {
    await renderOutline();
    const top = screen.getByRole("button", { name: "收缩至二级" });
    expect(top).not.toHaveAttribute("aria-pressed");
    expect(top).not.toHaveAttribute("aria-current");

    fireEvent.click(screen.getByRole("button", { name: "收缩至一级" }));
    expect(screen.getByRole("button", { name: "根A" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "根B" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "节A1" })).not.toBeInTheDocument();
    expect(top).not.toHaveAttribute("aria-pressed");
    expect(top).not.toHaveAttribute("aria-current");

    fireEvent.click(screen.getByRole("button", { name: "收缩至二级" }));
    expect(screen.getByRole("button", { name: "节A1" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "小节A1a" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "收缩至二级" })).not.toHaveAttribute("aria-pressed");

    fireEvent.click(screen.getByRole("button", { name: "收缩至三级" }));
    expect(screen.getByRole("button", { name: "小节A1a" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "细A1a" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "全部展开" }));
    expect(screen.getByRole("button", { name: "细A1a" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "节B1" })).toBeInTheDocument();
  });
});

describe("OutlineTool resizable width", () => {
  it("drags the divider to resize the panel, clamps the width, and hides it when collapsed", async () => {
    await renderOutline();
    const panel = document.querySelector(".note-outline-panel");
    expect(panel).not.toBeNull();
    const resizer = screen.getByRole("separator", { name: "调整大纲宽度" });
    expect(resizer).toHaveAttribute("aria-valuenow", "240");
    expect(panel!.style.getPropertyValue("--note-outline-width")).toBe("240px");

    fireEvent.pointerDown(resizer, { clientX: 240, pointerId: 1, button: 0 });
    fireEvent.pointerMove(resizer, { clientX: 320, pointerId: 1 });
    expect(resizer).toHaveAttribute("aria-valuenow", "320");
    expect(panel!.style.getPropertyValue("--note-outline-width")).toBe("320px");
    expect(localStorage.getItem(OUTLINE_WIDTH_KEY)).toBe("320");
    fireEvent.pointerUp(resizer, { clientX: 320, pointerId: 1 });

    fireEvent.pointerDown(resizer, { clientX: 320, pointerId: 2, button: 0 });
    fireEvent.pointerMove(resizer, { clientX: -500, pointerId: 2 });
    expect(resizer).toHaveAttribute("aria-valuenow", "192");
    fireEvent.pointerUp(resizer, { clientX: -500, pointerId: 2 });

    fireEvent.pointerDown(resizer, { clientX: 192, pointerId: 3, button: 0 });
    fireEvent.pointerMove(resizer, { clientX: 900, pointerId: 3 });
    expect(resizer).toHaveAttribute("aria-valuenow", "480");
    fireEvent.pointerUp(resizer, { clientX: 900, pointerId: 3 });

    fireEvent.click(screen.getByRole("button", { name: "收起大纲" }));
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "展开大纲" }));
    expect(screen.getByRole("separator")).toHaveAttribute("aria-valuenow", "480");
  });

  it("supports keyboard resizing and restores the persisted width on mount", async () => {
    localStorage.setItem(OUTLINE_WIDTH_KEY, "320");
    await renderOutline();
    const resizer = screen.getByRole("separator", { name: "调整大纲宽度" });
    expect(resizer).toHaveAttribute("aria-valuenow", "320");

    fireEvent.keyDown(resizer, { key: "ArrowLeft" });
    expect(resizer).toHaveAttribute("aria-valuenow", "304");
    fireEvent.keyDown(resizer, { key: "ArrowRight" });
    expect(resizer).toHaveAttribute("aria-valuenow", "320");
    fireEvent.keyDown(resizer, { key: "Home" });
    expect(resizer).toHaveAttribute("aria-valuenow", "192");
    fireEvent.keyDown(resizer, { key: "End" });
    expect(resizer).toHaveAttribute("aria-valuenow", "480");
    expect(localStorage.getItem(OUTLINE_WIDTH_KEY)).toBe("480");
  });
});

describe("OutlineTool virtual placeholders", () => {
  it("shows a virtual H1 placeholder that stays visible in expand-all and gates leading H2/H3", async () => {
    const blocks: readonly TestBlock[] = [
      { kind: "h", level: 2, text: "二级A" },
      { kind: "h", level: 3, text: "三级a" },
      { kind: "h", level: 2, text: "二级B" },
    ];
    await renderOutline(blocks);
    expect(screen.getByText(/虚拟一级标题占位/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "收缩至一级" }));
    expect(screen.getByText(/虚拟一级标题占位/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "二级A" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "三级a" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "展开：虚拟一级标题占位" }));
    expect(screen.getByRole("button", { name: "二级A" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "三级a" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "全部展开" }));
    expect(screen.getByText(/虚拟一级标题占位/)).toBeVisible();
    expect(screen.getByRole("button", { name: "三级a" })).toBeInTheDocument();
  });

  it("adds virtual H1 and H2 placeholders when the document starts with H3", async () => {
    const blocks: readonly TestBlock[] = [
      { kind: "h", level: 3, text: "三级A" },
      { kind: "h", level: 3, text: "三级B" },
    ];
    await renderOutline(blocks);
    expect(screen.getByText(/虚拟一级标题占位/)).toBeVisible();
    expect(screen.getByText(/虚拟二级标题占位/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "收缩至二级" }));
    expect(screen.getByText(/虚拟一级标题占位/)).toBeVisible();
    expect(screen.getByText(/虚拟二级标题占位/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "三级A" })).not.toBeInTheDocument();
  });

  it("gives only leading pre-H1 headings a virtual H1 parent when a real H1 appears later", async () => {
    const blocks: readonly TestBlock[] = [
      { kind: "h", level: 2, text: "开头二级" },
      { kind: "h", level: 1, text: "真正一级" },
      { kind: "h", level: 2, text: "附属二级" },
    ];
    await renderOutline(blocks);
    expect(screen.getByText(/虚拟一级标题占位/)).toBeVisible();
    expect(screen.getByRole("button", { name: "真正一级" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "收缩至一级" }));
    expect(screen.getByRole("button", { name: "真正一级" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "开头二级" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "附属二级" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "展开：虚拟一级标题占位" }));
    expect(screen.getByRole("button", { name: "开头二级" })).toBeInTheDocument();
  });

  it("virtual placeholder text is not clickable for navigation", async () => {
    const fake = await renderOutline([{ kind: "h", level: 2, text: "二级A" }]);
    fireEvent.click(screen.getByText(/虚拟一级标题占位/));
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
    expect(fake.dispatchSpy).not.toHaveBeenCalled();
  });
});

describe("OutlineTool origin locate button", () => {
  it("focus on a heading expands ancestors only, leaves target children collapsed and other branches unchanged", async () => {
    const fake = await renderOutline();
    fireEvent.click(screen.getByRole("button", { name: "收缩至一级" }));
    const target = fake.positions.get("节A1")!;
    fake.setSelection(target.pos + 1);
    vi.mocked(Element.prototype.scrollIntoView).mockClear();
    fireEvent.click(screen.getByRole("button", { name: "定位到当前焦点" }));
    expect(screen.getByRole("button", { name: "节A1" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "小节A1a" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "节B1" })).not.toBeInTheDocument();
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it("focus in body expands the containing heading branch recursively to the deepest level", async () => {
    const fake = await renderOutline();
    fireEvent.click(screen.getByRole("button", { name: "收缩至一级" }));
    const body = fake.positions.get("正文A1")!;
    fake.setSelection(body.pos + 1);
    fireEvent.click(screen.getByRole("button", { name: "定位到当前焦点" }));
    expect(screen.getByRole("button", { name: "节A1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "小节A1a" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "细A1a" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "小节A2a" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "节B1" })).not.toBeInTheDocument();
  });

  it("does nothing when focus is before the first heading", async () => {
    const blocks: readonly TestBlock[] = [
      { kind: "p", text: "前言" },
      { kind: "h", level: 1, text: "根A" },
      { kind: "h", level: 2, text: "节A1" },
    ];
    const fake = await renderOutline(blocks);
    fireEvent.click(screen.getByRole("button", { name: "收缩至一级" }));
    const preface = fake.positions.get("前言")!;
    fake.setSelection(preface.pos + 1);
    vi.mocked(Element.prototype.scrollIntoView).mockClear();
    const putBefore = apiMocks.apiPutNoteOutlineState.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "定位到当前焦点" }));
    expect(screen.queryByRole("button", { name: "节A1" })).not.toBeInTheDocument();
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
    expect(apiMocks.apiPutNoteOutlineState.mock.calls.length).toBe(putBefore);
  });
});

describe("OutlineTool persistence and editor edge cases", () => {
  it("loads collapsed state on mount, saves every state change, and restores after remount", async () => {
    const fake = createFakeEditor(MIXED);
    apiMocks.apiGetNoteOutlineState.mockResolvedValue({ collapsedKeys: [] });
    const first = render(<OutlineTool editor={fake.editor} userId="u1" noteUid={NOTE_UID} />);
    await waitFor(() => expect(apiMocks.apiGetNoteOutlineState).toHaveBeenCalledWith("u1", NOTE_UID));
    await screen.findByRole("button", { name: "根A" });
    const rootKey = rowKeyOf("根A");
    fireEvent.click(screen.getByRole("button", { name: "折叠：根A" }));
    await waitFor(() => expect(apiMocks.apiPutNoteOutlineState).toHaveBeenCalledWith(
      "u1",
      NOTE_UID,
      { collapsedKeys: [rootKey] },
    ));
    expect(screen.queryByRole("button", { name: "节A1" })).not.toBeInTheDocument();
    first.unmount();

    apiMocks.apiPutNoteOutlineState.mockClear();
    const reloaded = createFakeEditor(MIXED);
    apiMocks.apiGetNoteOutlineState.mockResolvedValue({ collapsedKeys: [rootKey] });
    render(<OutlineTool editor={reloaded.editor} userId="u1" noteUid={NOTE_UID} />);
    await waitFor(() => expect(screen.queryByRole("button", { name: "节A1" })).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "根A" })).toBeInTheDocument();
  });

  it("saves state after collapse-to-level and origin actions too", async () => {
    const fake = await renderOutline();
    apiMocks.apiPutNoteOutlineState.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "收缩至二级" }));
    await waitFor(() => expect(apiMocks.apiPutNoteOutlineState).toHaveBeenCalledTimes(1));
    const body = fake.positions.get("正文A1")!;
    fake.setSelection(body.pos + 1);
    fireEvent.click(screen.getByRole("button", { name: "定位到当前焦点" }));
    await waitFor(() => expect(apiMocks.apiPutNoteOutlineState).toHaveBeenCalledTimes(2));
  });

  it("keeps collapse state across heading rename and still navigates from heading text in read-only mode", async () => {
    const fake = await renderOutline(MIXED, { editable: false });
    fireEvent.click(screen.getByRole("button", { name: "折叠：根A" }));
    expect(screen.queryByRole("button", { name: "节A1" })).not.toBeInTheDocument();
    act(() => {
      fake.replaceBlocks(MIXED.map((block) => block.kind === "h" && block.text === "根A" ? { ...block, text: "根A改" } : block));
    });
    expect(screen.getByRole("button", { name: "根A改" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "节A1" })).not.toBeInTheDocument();

    vi.mocked(Element.prototype.scrollIntoView).mockClear();
    fireEvent.click(screen.getByRole("button", { name: "根B" }));
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    expect(fake.dispatchSpy).not.toHaveBeenCalled();
  });

  it("handles a document with no headings without crashing", async () => {
    await renderOutline([{ kind: "p", text: "只有正文" }]);
    expect(screen.queryByText(/虚拟/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "收缩至一级" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "收缩至一级" }));
    fireEvent.click(screen.getByRole("button", { name: "全部展开" }));
    fireEvent.click(screen.getByRole("button", { name: "定位到当前焦点" }));
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  });
});