import { describe, expect, it } from "vitest";
import { collectClipboardImageFiles } from "./note-clipboard-images.js";

function imageFile(name: string, type = "image/png"): File {
  return new File([new Uint8Array([1, 2, 3])], name, { type });
}

describe("collectClipboardImageFiles", () => {
  it("collects supported image files from clipboardData.files in order", () => {
    const first = imageFile("first.png");
    const text = new File(["hello"], "note.txt", { type: "text/plain" });
    const second = imageFile("second.webp", "image/webp");
    expect(collectClipboardImageFiles({
      files: [first, text, second],
      items: [],
    })).toEqual([first, second]);
  });

  it("falls back to clipboardData.items when files is empty", () => {
    const image = imageFile("clip.png");
    expect(collectClipboardImageFiles({
      files: [],
      items: [
        { kind: "string", type: "text/plain", getAsFile: () => null },
        { kind: "file", type: "image/png", getAsFile: () => image },
        { kind: "file", type: "image/png", getAsFile: () => image },
      ],
    })).toEqual([image]);
  });

  it("ignores unsupported and non-file clipboard entries", () => {
    const text = new File(["hello"], "note.txt", { type: "text/plain" });
    expect(collectClipboardImageFiles({
      files: [text],
      items: [{ kind: "file", type: "image/svg+xml", getAsFile: () => imageFile("vector.svg", "image/svg+xml") }],
    })).toEqual([]);
    expect(collectClipboardImageFiles(null)).toEqual([]);
  });
});
