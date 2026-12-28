import { createHash } from "node:crypto";
import path from "node:path";
import fse from "fs-extra";
import { MapService } from "../services/map-service.js";
import { findHtmlFiles, pickBoundOrDerivedPrimary } from "../services/map/html-files.js";
import { logWarn } from "../services/logger.js";
import { validateHtmlWithPlaywright, type ValidationResult } from "./validate-html.js";
import { repairHtmlValidation, type HtmlRepairInput } from "./html-validation-repair.js";
import { requiresVizIntent } from "./viz-intent-policy.js";

export interface HtmlValidationReport {
  readonly nodeId: string;
  readonly filename: string;
  readonly status: "passed" | "fixed" | "remaining" | "skipped";
  readonly errors: readonly string[];
  readonly rounds: number;
  readonly checks: number;
  readonly cached?: boolean;
}

export interface HtmlValidationInput extends Omit<HtmlRepairInput, "htmlPath" | "errors"> {
  readonly visualMode?: "off" | "auto" | "always";
}

export interface HtmlValidationDependencies {
  readonly validate?: typeof validateHtmlWithPlaywright;
  readonly repair?: typeof repairHtmlValidation;
}

function errorsOf(result: ValidationResult): string[] {
  if (result.skipped) return [`页面检查未执行：${result.skipHint}`];
  return [
    ...result.jsErrors.map(e => `JS错误: ${e}`),
    ...result.cssWarnings.map(e => `CSS警告: ${e}`),
    ...result.domErrors.map(e => `DOM错误: ${e}`),
  ];
}

/** One instance per user turn, shared by delegated runs and pre/post visual checks. */
export function createHtmlValidationSession(deps: HtmlValidationDependencies = {}) {
  const cache = new Map<string, HtmlValidationReport>();
  const validate = deps.validate ?? validateHtmlWithPlaywright;
  const repair = deps.repair ?? repairHtmlValidation;
  return {
    async inspect(input: HtmlValidationInput): Promise<HtmlValidationReport | null> {
      input.signal?.throwIfAborted();
      const maps = new MapService(input.dataDir);
      const nodeDir = path.join(input.dataDir, input.userId, "nodes", input.nodeId);
      // Do not recreate a deleted node, nor guess its type if metadata is unreadable.
      if (!await fse.pathExists(path.join(nodeDir, "node.json"))) return null;
      const node = await maps.readNode(input.userId, input.nodeId);
      const filename = pickBoundOrDerivedPrimary(node, await findHtmlFiles(nodeDir), input.nodeId);
      if (filename === null) return null;
      const htmlPath = path.join(nodeDir, filename);
      const required = requiresVizIntent(input.visualMode);
      const signature = async (): Promise<string> => `${input.userId}\0${input.nodeId}\0${path.resolve(htmlPath)}\0${required}\0${createHash("sha256").update(await fse.readFile(htmlPath)).digest("hex")}`;
      let key = await signature();
      const hit = cache.get(key);
      if (hit) return { ...hit, cached: true };
      let rounds = 0;
      let checks = 0;
      let result: ValidationResult;
      let errors: string[];
      let status: HtmlValidationReport["status"] = "remaining";
      for (;;) {
        input.signal?.throwIfAborted();
        result = await validate(htmlPath, { requireVizIntent: required, signal: input.signal });
        checks++;
        input.signal?.throwIfAborted();
        errors = errorsOf(result);
        if (result.skipped) { status = "skipped"; break; }
        if (result.passed) { status = rounds > 0 ? "fixed" : "passed"; break; }
        // Partial loads are infrastructure failures; editing content cannot repair them.
        if (result.domErrors.some(e => e.startsWith("Page load timed out") || e.startsWith("Page resources failed to load"))) break;
        if (node.node_type === "page:quiz" || node.node_type === "page:wrongbook" || rounds >= 2) break;
        rounds++;
        try {
          await repair({ ...input, htmlPath, errors });
        } catch (err) {
          input.signal?.throwIfAborted();
          if (err instanceof Error && err.name === "AbortError") throw err;
          logWarn("html-validation: repair failed", { nodeId: input.nodeId, err: err instanceof Error ? err.message : String(err) });
          errors.push("自动修复调用失败，请检查模型连接后重试。");
          break;
        }
        input.signal?.throwIfAborted();
        const after = await signature();
        if (after === key) break;
        key = after;
      }
      input.signal?.throwIfAborted();
      if (status === "passed" || status === "fixed") {
        await maps.removeNodeAuxFile(input.userId, input.nodeId, "_validation.json", { label: "agent-flow:validation" });
      } else {
        // Keep the existing auxiliary report format; append repair failures to domErrors.
        const extra = errors.filter(e => e.startsWith("自动修复"));
        await maps.writeNodeAuxFile(input.userId, input.nodeId, "_validation.json", JSON.stringify({ ...result, domErrors: [...result.domErrors, ...extra] }, null, 2) + "\n", { label: "agent-flow:validation" });
      }
      const report: HtmlValidationReport = { nodeId: input.nodeId, filename, status, rounds, checks, errors };
      cache.set(key, report);
      return report;
    },
  };
}

export type HtmlValidationSession = ReturnType<typeof createHtmlValidationSession>;
