/**
 * Inline label editing for map nodes.
 *
 * Nodes are SVG `<g>` elements containing a `.node-rect` rect and one or more `.node-label`
 * `<text>` lines. SVG text can't be contentEditable, so editing overlays a `<foreignObject>`
 * (HTML `<input>`) on top of the node. Because the foreignObject is appended inside the
 * node `<g>`, it automatically follows the parent's zoom/pan transform — no manual
 * coordinate mapping needed.
 *
 * Lifecycle: beginInlineEdit() mounts the input + focuses + selects; Enter saves,
 * Esc and blur end the edit without saving and report how it ended. KnowledgeMap
 * decides whether to undo an insert.
 */

import * as d3 from "d3";

const EDIT_INPUT_FONT_SIZE = 12;

type EditDismissReason = "escape" | "blur";

export interface InlineEditHandle {
  /** The foreignObject element that was appended (null if not mounted, e.g. in jsdom). */
  foreignObject: SVGForeignObjectElement | null;
  /** Tear down the editor and restore the label. Safe to call when not editing. */
  end: () => void;
}

/**
 * Mount an inline editor on a node `<g>` element.
 *
 * @param nodeG  The D3-selected (or raw) node group element to edit.
 * @param initialLabel  The label text to prefill (selected, so typing replaces it).
 * @param width   Rect width (from measureNode) — foreignObject covers the rect.
 * @param height  Rect height.
 * @param onSave  Called with the trimmed value when the user presses Enter. If it throws,
 *                the editor stays mounted (caller may show an error).
 * @param onDismiss Called on Esc or blur (click-away) with no save.
 */
export function beginInlineEdit(
  nodeG: SVGGElement,
  initialLabel: string,
  width: number,
  height: number,
  onSave: (value: string) => void | Promise<void>,
  onDismiss: (reason: EditDismissReason) => void,
): InlineEditHandle {
  const g = d3.select(nodeG);

  // Hide the label text lines while editing.
  g.selectAll<SVGTextElement, unknown>(".node-label").style("display", "none");

  const foreignObject = g
    .append("foreignObject")
    .attr("class", "node-edit-fo")
    .attr("x", -width / 2)
    .attr("y", -height / 2)
    .attr("width", width)
    .attr("height", height) as unknown as d3.Selection<SVGForeignObjectElement, unknown, null, undefined>;

  const foNode = foreignObject.node();

  if (!foNode) {
    return { foreignObject: null, end: () => restore(nodeG) };
  }

  // Build the input inside the foreignObject. Using namespace-qualified createElementNS
  // so the browser treats it as HTML inside SVG foreignObject.
  const input = document.createElementNS("http://www.w3.org/1999/xhtml", "input") as HTMLInputElement;
  input.type = "text";
  input.value = initialLabel;
  input.style.width = "100%";
  input.style.height = "100%";
  input.style.border = "2px solid #1976d2";
  input.style.borderRadius = "4px";
  input.style.outline = "none";
  input.style.fontSize = `${EDIT_INPUT_FONT_SIZE}px`;
  input.style.textAlign = "center";
  input.style.fontFamily = "inherit";
  input.style.background = "#fff";
  input.style.boxSizing = "border-box";
  input.setAttribute("data-testid", "node-edit-input");
  foNode.appendChild(input);

  let done = false;
  let saving = false; // true while onSave is in-flight; blur during save must not cancel
  const finish = async (action: "save" | EditDismissReason) => {
    if (done || saving) return;
    if (action === "save") {
      saving = true;
      try {
        await onSave(input.value.trim());
        // Save succeeded — tear down.
        restore(nodeG);
        done = true;
      } catch {
        // Save failed — keep editor mounted so the user can fix / retry.
        // Re-focus so the user can edit again; a subsequent Enter retries.
        saving = false;
        requestAnimationFrame(() => input.focus());
      } finally {
        saving = false;
      }
    } else {
      done = true;
      restore(nodeG);
      onDismiss(action);
    }
  };

  input.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      void finish("save");
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      void finish("escape");
    }
  });
  // A click elsewhere closes the editor. The finish guard ignores it during save.
  input.addEventListener("blur", () => {
    void finish("blur");
  });

  // Focus + select after the DOM has mounted.
  requestAnimationFrame(() => {
    input.focus();
    input.select();
  });

  return {
    foreignObject: foNode,
    end: () => restore(nodeG),
  };
}

/** Restore the node group to its non-editing state (remove foreignObject, show label). */
function restore(nodeG: SVGGElement): void {
  const g = d3.select(nodeG);
  g.selectAll(".node-edit-fo").remove();
  g.selectAll<SVGTextElement, unknown>(".node-label").style("display", null);
}
