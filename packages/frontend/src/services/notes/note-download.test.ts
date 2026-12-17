import { describe, it, expect } from "vitest";
import {
  buildNoteDownload,
  buildStoredZip,
  collectMarkdownDownloadImages,
  safeNoteDownloadBaseName,
} from "./note-download.js";

function parseStoredZip(bytes: Uint8Array): Array<{ name: string; data: Uint8Array; crc: number }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const entries: Array<{ name: string; data: Uint8Array; crc: number }> = [];
  let offset = 0;
  while (offset + 30 <= bytes.byteLength && view.getUint32(offset, true) === 0x04034b50) {
    const crc = view.getUint32(offset + 14, true);
    const size = view.getUint32(offset + 18, true);
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const name = decoder.decode(bytes.slice(offset + 30, offset + 30 + nameLength));
    const dataStart = offset + 30 + nameLength + extraLength;
    entries.push({ name, data: bytes.slice(dataStart, dataStart + size), crc });
    offset = dataStart + size;
  }
  return entries;
}

describe("note Markdown download", () => {
  it("collects local/external image references and skips code or invalid paths", () => {
    const markdown = [
      "![a](./assets/a.png?x=1)",
      "![b](assets/b.png)",
      "![same](./assets/a.png)",
      "![ext](https://example.com/x.png)",
      "![ref][img]",
      "code example `![inline](./assets/inline.png)`",
      "```md",
      "![fenced](./assets/fenced.png)",
      "```",
      "![bad](../outside.png)",
      "",
      "[img]: ./assets/ref.png",
    ].join("\n");
    expect(collectMarkdownDownloadImages(markdown)).toEqual([
      { kind: "local", path: "./assets/a.png" },
      { kind: "local", path: "./assets/b.png" },
      { kind: "external", url: "https://example.com/x.png" },
      { kind: "local", path: "./assets/ref.png" },
    ]);
    expect(safeNoteDownloadBaseName(" a/b:c*? ")).toBe("a_b_c__");
  });

  it("returns plain Markdown when there are no local images", async () => {
    const captured: BlobPart[][] = [];
    const result = await buildNoteDownload({
      title: "My note",
      markdown: "# Title\n\n![ext](https://example.com/x.png)\n",
      resolveAsset: async () => null,
      createBlob: (parts, options) => {
        captured.push(parts);
        return new Blob(parts, options);
      },
    });
    expect(result.kind).toBe("markdown");
    expect(result.filename).toBe("My note.md");
    expect(result.externalImages).toEqual(["https://example.com/x.png"]);
    expect(captured[0]).toEqual(["# Title\n\n![ext](https://example.com/x.png)\n"]);
  });

  it("builds a plain ZIP with note.md, fetchable assets, and a missing/external list", async () => {
    const resolved: string[] = [];
    const bytes = Uint8Array.of(1, 2, 3, 4);
    let zipBytes = new Uint8Array();
    const result = await buildNoteDownload({
      title: "Note: red",
      markdown: "![red](./assets/red.png)\n![gone](./assets/gone.png)\n![ext](https://example.com/x.png)\n",
      resolveAsset: async (path) => {
        resolved.push(path);
        return path === "./assets/red.png" ? bytes : null;
      },
      createBlob: (parts) => {
        const first = parts[0];
        if (first instanceof Uint8Array) zipBytes = first;
        return new Blob(parts, { type: "application/zip" });
      },
    });
    expect(result.kind).toBe("zip");
    expect(result.filename).toBe("Note_ red.zip");
    expect(result.missingImages).toEqual(["./assets/gone.png"]);
    expect(resolved).toEqual(["./assets/red.png", "./assets/gone.png"]);
    const entries = parseStoredZip(zipBytes);
    expect(entries.map((entry) => entry.name)).toEqual([
      "note.md",
      "assets/red.png",
      "missing-images.txt",
    ]);
    expect(Array.from(entries[1]!.data)).toEqual([1, 2, 3, 4]);
    const text = new TextDecoder().decode(entries[2]!.data);
    expect(text).toContain("./assets/gone.png (missing)");
    expect(text).toContain("https://example.com/x.png (external)");
    expect(entries.some((entry) => entry.name === "manifest.json" || entry.name.startsWith("nodes/"))).toBe(false);
  });

  it("writes valid stored ZIP CRC/headers", () => {
    const entries = parseStoredZip(buildStoredZip([{
      name: "a.txt",
      data: new TextEncoder().encode("123456789"),
    }]));
    expect(entries).toHaveLength(1);
    expect(entries[0]!.name).toBe("a.txt");
    expect(entries[0]!.crc).toBe(0xcbf43926);
    expect(new TextDecoder().decode(entries[0]!.data)).toBe("123456789");
  });
});
