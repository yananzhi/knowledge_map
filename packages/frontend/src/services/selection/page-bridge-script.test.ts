import { describe, it, expect } from "vitest";
import {
  SELECTION_BRIDGE_SCRIPT,
  SELECTION_BRIDGE_SCRIPT_ATTR,
  SelectionBridgePayloadSchema,
  injectSelectionBridge,
} from "./page-bridge-script.js";

describe("page selection bridge", () => {
  it("injects the bridge script before </body> and is idempotent", () => {
    const html = "<html><body><p>hi</p></body></html>";
    const injected = injectSelectionBridge(html);
    expect(injected).toContain(SELECTION_BRIDGE_SCRIPT_ATTR);
    expect(injected.indexOf(SELECTION_BRIDGE_SCRIPT_ATTR)).toBeLessThan(injected.indexOf("</body>"));
    expect(injectSelectionBridge(injected)).toBe(injected);
  });

  it("appends when there is no body tag", () => {
    const injected = injectSelectionBridge("<p>fragment</p>");
    expect(injected.endsWith("</script>")).toBe(true);
    expect(injected).toContain("__kwSelectionBridgeInstalled");
  });

  it("script listens for contextmenu and selectionchange and posts selection_context", () => {
    expect(SELECTION_BRIDGE_SCRIPT).toContain("contextmenu");
    expect(SELECTION_BRIDGE_SCRIPT).toContain("selectionchange");
    expect(SELECTION_BRIDGE_SCRIPT).toContain("selection_context");
    expect(SELECTION_BRIDGE_SCRIPT).toContain("selection_dismiss");
    expect(SELECTION_BRIDGE_SCRIPT).toContain("pointerdown");
    expect(SELECTION_BRIDGE_SCRIPT).toContain("keydown");
    expect(SELECTION_BRIDGE_SCRIPT).toContain("Escape");
    expect(SELECTION_BRIDGE_SCRIPT).toContain("preventDefault");
  });

  it("validates bridge payloads", () => {
    const valid = SelectionBridgePayloadSchema.safeParse({
      kind: "contextmenu",
      text: "选中",
      truncated: false,
      pageTitle: "页面",
      location: { headingPath: ["章节"], startOffset: 1, endOffset: 3, viewportRatio: 0.1 },
      rect: { left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 },
      point: { x: 5, y: 5 },
    });
    expect(valid.success).toBe(true);
    expect(SelectionBridgePayloadSchema.safeParse({ kind: "contextmenu", text: "" }).success).toBe(false);
    expect(SelectionBridgePayloadSchema.safeParse({ kind: "other", text: "x", truncated: false, location: { headingPath: [] } }).success).toBe(false);
  });
});
