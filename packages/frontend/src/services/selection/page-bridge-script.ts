import { z } from "zod";
import { SelectionLocationSchema } from "@knowledge-world/shared";

/**
 * Script injected into page iframes (learning pages / help pages).
 * Self-contained ES5-ish IIFE: it must not rely on bundler imports because it
 * runs inside the sandboxed iframe document.
 *
 * Messages sent to the parent:
 *   { action: "selection_context", payload: SelectionBridgePayload }
 */
export const SELECTION_BRIDGE_SCRIPT = `(function () {
  if (window.__kwSelectionBridgeInstalled) return;
  window.__kwSelectionBridgeInstalled = true;
  var MAX = 4000;
  var HEADINGS = "h1,h2,h3,h4,h5,h6";
  var BLOCKS = "p,li,td,th,blockquote,pre,h1,h2,h3,h4,h5,h6,figcaption";
  function post(payload) {
    try { window.parent.postMessage({ action: "selection_context", payload: payload }, "*"); } catch (e) {}
  }
  function postDismiss() {
    try { window.parent.postMessage({ action: "selection_dismiss" }, "*"); } catch (e) {}
  }
  function elOf(node) {
    if (!node) return null;
    return node.nodeType === 1 ? node : (node.parentElement || null);
  }
  function lengthBefore(root, container, offset) {
    try {
      var r = document.createRange();
      r.selectNodeContents(root);
      r.setEnd(container, offset);
      return r.toString().length;
    } catch (e) { return 0; }
  }
  function collectHeadings(root, range) {
    var nodes = root.querySelectorAll(HEADINGS);
    var stack = [];
    var start = range.startContainer;
    for (var i = 0; i < nodes.length; i++) {
      var h = nodes[i];
      var contains = h.contains(start);
      if (!contains) {
        var pos = h.compareDocumentPosition(start);
        var follows = (pos & 4) !== 0;
        var disconnected = (pos & 1) !== 0;
        if (disconnected || !follows) break;
      }
      var text = (h.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120);
      var level = Number(h.tagName.slice(1)) || 1;
      if (text) {
        while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop();
        stack.push({ level: level, text: text });
      }
      if (contains) break;
    }
    var out = [];
    for (var j = 0; j < stack.length; j++) out.push(stack[j].text);
    return out;
  }
  function build(kind, extra) {
    var sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    var range = sel.getRangeAt(0);
    var raw = sel.toString();
    var trimmed = raw.trim();
    if (!trimmed) return null;
    var truncated = trimmed.length > MAX;
    var text = truncated ? trimmed.slice(0, MAX) : trimmed;
    var root = document.body || document.documentElement;
    var headingPath = collectHeadings(root, range);
    var startEl = elOf(range.startContainer);
    var block = startEl && startEl.closest ? startEl.closest(BLOCKS) : null;
    if (block && !root.contains(block)) block = null;
    var startOffset = lengthBefore(root, range.startContainer, range.startOffset);
    var endOffset = lengthBefore(root, range.endContainer, range.endOffset);
    var prefix = null;
    var suffix = null;
    var blockTag = null;
    var blockIndex = null;
    if (block) {
      blockTag = block.tagName.toLowerCase();
      var parent = block.parentElement;
      if (parent) {
        var same = [];
        for (var i = 0; i < parent.children.length; i++) {
          if (parent.children[i].tagName === block.tagName) same.push(parent.children[i]);
        }
        var idx = same.indexOf(block);
        if (idx >= 0) blockIndex = idx;
      }
      var blockText = (block.textContent || "").replace(/\\s+/g, " ");
      var bStart = lengthBefore(block, range.startContainer, range.startOffset);
      var bEnd = lengthBefore(block, range.endContainer, range.endOffset);
      var before = blockText.slice(Math.max(0, bStart - 40), bStart).trim();
      var after = blockText.slice(bEnd, bEnd + 40).trim();
      if (before) prefix = before.slice(0, 80);
      if (after) suffix = after.slice(0, 80);
    }
    var dr = range.getBoundingClientRect();
    var rect = { left: dr.left, top: dr.top, right: dr.right, bottom: dr.bottom, width: dr.width, height: dr.height };
    var scrollH = Math.max(1, document.documentElement.scrollHeight || 1);
    var scrollY = window.scrollY || window.pageYOffset || 0;
    var ratio = Math.max(0, Math.min(1, (dr.top + scrollY) / scrollH));
    var loc = {
      headingPath: headingPath,
      startOffset: startOffset,
      endOffset: endOffset,
      viewportRatio: ratio
    };
    if (blockTag) loc.blockTag = blockTag;
    if (blockIndex !== null) loc.blockIndex = blockIndex;
    if (prefix) loc.prefix = prefix;
    if (suffix) loc.suffix = suffix;
    var payload = {
      kind: kind,
      text: text,
      truncated: truncated,
      pageTitle: (document.title || "").slice(0, 200),
      location: loc,
      rect: rect
    };
    if (extra) {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) payload[k] = extra[k];
      }
    }
    return payload;
  }
  document.addEventListener("pointerdown", function () { postDismiss(); }, true);
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" || e.key === "Esc") postDismiss();
  }, true);
  document.addEventListener("contextmenu", function (e) {
    var p = build("contextmenu", { point: { x: e.clientX, y: e.clientY } });
    if (!p) { postDismiss(); return; }
    if (e.preventDefault) e.preventDefault();
    post(p);
  }, true);
  var timer = null;
  document.addEventListener("selectionchange", function () {
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () {
      timer = null;
      var p = build("selection", null);
      if (p) post(p);
    }, 250);
  });
})();`;

export const SELECTION_BRIDGE_SCRIPT_ATTR = "data-kw-selection-bridge";

/** Inject the bridge script before </body> (or append if missing). Idempotent. */
export function injectSelectionBridge(html: string): string {
  if (html.includes(SELECTION_BRIDGE_SCRIPT_ATTR)) return html;
  const scriptTag = `<script ${SELECTION_BRIDGE_SCRIPT_ATTR}>${SELECTION_BRIDGE_SCRIPT}<\/script>`;
  const idx = html.toLowerCase().lastIndexOf("</body>");
  if (idx >= 0) return `${html.slice(0, idx)}${scriptTag}${html.slice(idx)}`;
  return `${html}${scriptTag}`;
}

/** Same-origin iframe (server mode / manual pages): inject bridge into loaded document. */
export function installSelectionBridgeInDocument(doc: Document | null | undefined): void {
  if (!doc || !doc.documentElement) return;
  try {
    if (doc.querySelector(`script[${SELECTION_BRIDGE_SCRIPT_ATTR}]`)) return;
    const script = doc.createElement("script");
    script.setAttribute(SELECTION_BRIDGE_SCRIPT_ATTR, "1");
    script.textContent = SELECTION_BRIDGE_SCRIPT;
    (doc.body ?? doc.documentElement).appendChild(script);
  } catch {
    // Cross-origin document — cannot inject (desktop manual pages).
  }
}

export const SelectionBridgeRectSchema = z.object({
  left: z.number(),
  top: z.number(),
  right: z.number(),
  bottom: z.number(),
  width: z.number(),
  height: z.number(),
}).strict();

export const SelectionBridgePayloadSchema = z.object({
  kind: z.enum(["contextmenu", "selection"]),
  text: z.string().min(1).max(4000),
  truncated: z.boolean(),
  pageTitle: z.string().max(200).default(""),
  location: SelectionLocationSchema,
  rect: SelectionBridgeRectSchema.optional(),
  point: z.object({ x: z.number(), y: z.number() }).strict().optional(),
}).strict();

export type SelectionBridgePayload = z.infer<typeof SelectionBridgePayloadSchema>;
