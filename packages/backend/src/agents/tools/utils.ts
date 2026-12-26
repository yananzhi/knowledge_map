/**
 * Shared utility functions for agent tools.
 *
 * Pure functions extracted from the original tools.ts that are used by
 * multiple tool-group modules or the plan-tools module.
 */

import fse from "fs-extra";
import path from "node:path";
import { findPrimaryHtmlFile } from "../../services/map-service.js";
import { logWarn } from "../../services/logger.js";
import type { ProfileService } from "../../services/profile-service.js";

// ---------------------------------------------------------------------------
// Visualization plan types & parser
// ---------------------------------------------------------------------------

export interface Visualization {
  viz_id: string;
  title: string;
  description: string;
  anim_id?: string;
}

export function parseVisualizationsFromPlan(plan: string, nodeId: string, singleFileMode = false): Visualization[] {
  const results: Visualization[] = [];
  const sections: Array<{ title: string; content: string }> = [];

  const planLines = plan.split("\n");
  let currentSection: { title: string; content: string } | null = null;

  for (const line of planLines) {
    const headerMatch = line.match(/#{2,3}\s*(?:章节\d*[：:]?\s*)?(.+)/);
    if (headerMatch && headerMatch[1].trim().length > 0) {
      if (currentSection) {
        sections.push(currentSection);
      }
      currentSection = { title: headerMatch[1].trim(), content: "" };
    } else if (currentSection) {
      currentSection.content += line + "\n";
    }
  }
  if (currentSection) {
    sections.push(currentSection);
  }

  let vizIndex = 0;
  for (const section of sections) {
    const needsViz = section.content.includes("是") &&
      (section.content.includes("可视化") || section.content.includes("动画") || section.content.includes("示意图") || section.content.includes("动图") || section.content.includes("交互"));

    if (needsViz) {
      vizIndex++;
      const descLines = section.content.split("\n").filter((l: string) =>
        l.trim().length > 0 && !l.match(/^#{1,3}\s/)
      );
      const description = `${section.title}\n${descLines.join("\n")}`.trim();
      const vizId = `viz-${vizIndex}`;
      const animId = singleFileMode ? `anim-${section.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}` : undefined;
      results.push({ viz_id: vizId, title: section.title, description, anim_id: animId });
    }
  }

  if (results.length === 0) {
    results.push({
      viz_id: `viz-1`,
      title: `${nodeId}可视化`,
      description: plan,
      anim_id: singleFileMode ? "anim-visualization" : undefined,
    });
  }

  return results;
}

// ---------------------------------------------------------------------------
// Orphan viz file cleanup
// ---------------------------------------------------------------------------

/** Scan the main page HTML for iframe src URLs referencing viz files,
 *  then delete any viz/*.html files not referenced by any iframe.
 *  Returns the list of deleted filenames. */
export async function cleanupOrphanVizFiles(nodeDir: string, vizDir: string): Promise<string[]> {
  // Find the primary HTML file for this node
  const primaryHtml = await findPrimaryHtmlFile(nodeDir, path.basename(nodeDir));
  if (!primaryHtml) return [];

  let mainHtml: string;
  try {
    mainHtml = await fse.readFile(path.join(nodeDir, primaryHtml), "utf-8");
  } catch {
    return [];
  }

  // Extract all viz filenames referenced by iframes: /api/pages/{userId}/{nodeId}/viz/{filename}.html
  const referencedVizFiles = new Set<string>();
  const vizRefRegex = /\/viz\/([a-z0-9_-]+\.html)/g;
  let match: RegExpExecArray | null;
  while ((match = vizRefRegex.exec(mainHtml)) !== null) {
    referencedVizFiles.add(match[1]);
  }

  // List all .html files in viz/ directory
  let vizFiles: string[];
  try {
    vizFiles = (await fse.readdir(vizDir)).filter(f => f.endsWith(".html") && !f.startsWith("_"));
  } catch {
    return [];
  }

  // Delete files not referenced by any iframe
  const deleted: string[] = [];
  for (const vf of vizFiles) {
    if (!referencedVizFiles.has(vf)) {
      try {
        await fse.unlink(path.join(vizDir, vf));
        deleted.push(vf);
      } catch (err) {
        // best-effort cleanup
        logWarn("tools: cleanupOrphanVizFiles unlink failed (best-effort)", { vizFile: vf, err: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  return deleted;
}

// ---------------------------------------------------------------------------
// Profile reconcile trigger helpers (v2.3) — 数据源变更后的精确触发点
// ---------------------------------------------------------------------------

/**
 * await 触发：工具执行成功后等待 reconcile 完成（#1 考试评估 / #3 update_status）。
 * ProfileService.reconcileProfile 自身失败不阻断（catch + 返回 last-known-good），
 * 这里再加一层防御避免未处理 rejection 污染工具结果。
 */
export async function reconcileProfileAwait(
  profileService: ProfileService | undefined,
  userId: string,
  context: string,
): Promise<void> {
  if (!profileService) return;
  try {
    await profileService.reconcileProfile(userId);
  } catch (err) {
    logWarn("tools: profile reconcile failed (awaited)", {
      context,
      userId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * fire-and-forget 触发：节点结构变更（#4 create/update/move/delete）低优先级，
 * 不阻塞工具返回延迟。reconcile 内部已 catch，此处只兜未处理 rejection。
 */
const pendingProfileReconciles = new Set<Promise<void>>();

export function reconcileProfileFireAndForget(
  profileService: ProfileService | undefined,
  userId: string,
  context: string,
): void {
  if (!profileService) return;
  let task: Promise<void>;
  task = profileService.reconcileProfile(userId).then(
    () => undefined,
    (err: unknown) => {
      logWarn("tools: profile reconcile failed (fire-and-forget)", {
        context,
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    },
  ).finally(() => {
    pendingProfileReconciles.delete(task);
  });
  pendingProfileReconciles.add(task);
}

/**
 * 等待所有已触发的 fire-and-forget profile reconcile 结束。
 * 测试 teardown 在删除数据目录前调用，避免后台 reconcile 在目录删除后仍
 * 调用 readFullMap 自动初始化地图，与新测试的初始化/清理产生竞态。
 */
export async function waitForPendingProfileReconciles(): Promise<void> {
  while (pendingProfileReconciles.size > 0) {
    await Promise.allSettled([...pendingProfileReconciles]);
  }
}
