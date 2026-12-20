import { describe, it, expect, afterEach } from "vitest";
import { extractDomSelection, truncateSelectionText } from "./dom-selection.js";

function selectText(root: HTMLElement, selector: string, start: number, end: number): Selection {
  const el = root.querySelector(selector);
  if (!el || !el.firstChild) throw new Error("missing element");
  const range = document.createRange();
  range.setStart(el.firstChild, start);
  range.setEnd(el.firstChild, end);
  const selection = window.getSelection();
  if (!selection) throw new Error("no selection");
  selection.removeAllRanges();
  selection.addRange(range);
  return selection;
}

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  document.body.innerHTML = "";
});

describe("extractDomSelection", () => {
  it("extracts text, heading path, block info, offsets and context", () => {
    const root = document.createElement("div");
    root.innerHTML = `
      <h1>大气压强</h1>
      <h2>一、大气压强的存在</h2>
      <p>我们来看大气压强产生的原因是空气受到重力作用这是因为</p>
      <p>第二段</p>
    `;
    document.body.appendChild(root);
    const paragraphText = root.querySelector("p")!.firstChild!;
    const full = paragraphText.textContent!;
    const start = full.indexOf("大气压强产生");
    const end = start + "大气压强产生的原因是空气受到重力作用".length;
    const selection = selectText(root, "p", start, end);

    const extracted = extractDomSelection(root, selection);
    expect(extracted).not.toBeNull();
    expect(extracted!.text).toBe("大气压强产生的原因是空气受到重力作用");
    expect(extracted!.truncated).toBe(false);
    expect(extracted!.headingPath).toEqual(["大气压强", "一、大气压强的存在"]);
    expect(extracted!.blockTag).toBe("p");
    expect(extracted!.blockIndex).toBe(0);
    expect(extracted!.prefix).toBe("我们来看");
    expect(extracted!.suffix).toBe("这是因为");
    expect(extracted!.startOffset).toBeGreaterThan(0);
    expect(extracted!.endOffset).toBeGreaterThan(extracted!.startOffset!);
  });

  it("returns null for empty or outside selections", () => {
    const root = document.createElement("div");
    root.innerHTML = "<p>inside</p>";
    document.body.appendChild(root);
    const outside = document.createElement("p");
    outside.textContent = "outside";
    document.body.appendChild(outside);

    expect(extractDomSelection(root, null)).toBeNull();
    window.getSelection()?.removeAllRanges();
    expect(extractDomSelection(root)).toBeNull();

    const range = document.createRange();
    range.setStart(outside.firstChild!, 0);
    range.setEnd(outside.firstChild!, 3);
    window.getSelection()!.addRange(range);
    expect(extractDomSelection(root)).toBeNull();
  });

  it("truncates very long selections", () => {
    const result = truncateSelectionText("x".repeat(4100));
    expect(result.truncated).toBe(true);
    expect(result.text).toHaveLength(4000);
    expect(truncateSelectionText("  short  ")).toEqual({ text: "short", truncated: false });
  });
});
