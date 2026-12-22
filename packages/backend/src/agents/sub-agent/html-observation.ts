/**
 * Per-subagent HTML observation state (design §3.2 / T15). Each
 * `buildTools` call creates one instance, so a subagent never borrows its
 * parent's (or another subagent's) observations. Reads record the full file
 * bytes; edits validate the same bytes before writing and refresh after a
 * successful write.
 */
import fse from "fs-extra";
import path from "node:path";
import { isDomainConcurrencyEnabled } from "../../services/concurrency/mode.js";
import {
  HtmlObservationGate,
  HtmlObservationStore,
  makeObservationKey,
  type FileStatSnapshot,
} from "../html-observation.js";

export class SubAgentHtmlObservation {
  private readonly store = new HtmlObservationStore();

  private gate(): HtmlObservationGate {
    return new HtmlObservationGate(this.store);
  }

  private async statOf(htmlPath: string): Promise<FileStatSnapshot> {
    const stat = await fse.stat(htmlPath);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  }

  /** Record the current full file bytes after a successful read tool. */
  async recordFile(userId: string, nodeId: string, htmlPath: string): Promise<void> {
    try {
      const content = await fse.readFile(htmlPath, "utf-8");
      const stat = await this.statOf(htmlPath);
      this.gate().observe(
        makeObservationKey(userId, nodeId, path.basename(htmlPath)),
        content,
        stat,
      );
    } catch {
      // Missing/unreadable page: no observation recorded (fail-closed later).
    }
  }

  /**
   * Validate that the exact full-file bytes were observed by this subagent.
   * Returns an error string for the model in domain mode, or null when fresh.
   */
  async requireFresh(
    userId: string,
    nodeId: string,
    htmlPath: string,
    currentHtml: string,
  ): Promise<string | null> {
    if (!isDomainConcurrencyEnabled()) return null;
    let stat: FileStatSnapshot;
    try {
      stat = await this.statOf(htmlPath);
    } catch {
      return "FS_NOT_OBSERVED: 页面不存在或不可读，请先用 search_html / read_html_range 读取页面后再编辑。";
    }
    const check = this.gate().requireFresh(
      makeObservationKey(userId, nodeId, path.basename(htmlPath)),
      currentHtml,
      stat,
    );
    if (check.ok) return null;
    return `${check.code}: ${check.remedy}`;
  }
}
