/**
 * Thin re-export shim for backward compatibility.
 *
 * All implementation has been moved to `tools/` subdirectory.
 * Existing imports like `from "../agents/tools.js"` continue to work
 * because TypeScript resolves `./tools.js` to this file first
 * (file takes precedence over directory).
 */

export type { ToolResult, AgentToolDef } from "./tools/index.js";
export {
  createAgentTools,
  buildVizHtmlDocument,
  buildHtmlDocument,
  isValidTransition,
  cleanupOrphanVizFiles,
} from "./tools/index.js";
