import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * reset-user-state.ts — e2e 用例的用户态卫生（e2e 专用基建）。
 *
 * 背景（2026-10-18 定位）：`start_batch` 有 F-R1-13 grounding 守卫
 * （`agents/orchestrator/batch-job-tools.ts:160-176`）：**该用户磁盘上已有批次**、而本轮
 * 又没先调 `list_batches`/`query_batch` 时，直接 start 会被拒：
 *   「本轮尚未核对现存批次（已有 N 个），直接 start 会重复 spend…」
 *
 * e2e 用户是长期复用的（`e2eskill-sys4` 实测攒了 8 个批次文件），于是**每次跑都被这条守卫拦住**，
 * 表现为「等不到『后台批量任务已启动』卡片」——看起来像模型不干活，其实是残留数据触发护栏。
 *
 * 因此 skill 类 spec 在发消息前，先把该用户的批次目录清空，让用例回到"全新用户"语义。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** packages/backend/data —— 与 plan-link-reorg.spec.ts 的取法一致（后端 cwd = packages/backend）。 */
const DATA_ROOT = path.resolve(__dirname, "../../backend/data");

/**
 * 确保该用户有 LLM 配置（没有就从 `default` 复制一份）。
 *
 * 2026-10-18：配合「每次运行全新用户」的隔离做法——**新用户默认没有 config.json**，
 * 前端会显示「还没配置 LLM，去设置」的引导而不发消息（实测：发送后 60s 内不出现「停止生成」）。
 * 必须在 `page.goto(?user=...)` **之前**调用。
 */
export async function ensureUserConfig(
  userId: string,
  options: { readonly overwrite?: boolean } = {},
): Promise<boolean> {
  const legacySrc = path.join(DATA_ROOT, "default", "config.json");
  const v1Src = path.join(DATA_ROOT, "_knowledge-maps", "default", "settings", "config.json");
  let changed = false;

  // 旧布局目标：新用户首次 bootstrap / V0→V1 迁移会从这里带走配置。
  const legacyDst = path.join(DATA_ROOT, userId, "config.json");
  if (
    (options.overwrite || !(await fse.pathExists(legacyDst))) &&
    (await fse.pathExists(legacySrc))
  ) {
    await fse.ensureDir(path.dirname(legacyDst));
    await fse.copy(legacySrc, legacyDst, { overwrite: true });
    changed = true;
  }

  // V1 布局目标：后端实际读取的共享设置。只在该用户已有多地图空间时覆盖，
  // 不凭空造半个 V1 目录（否则 detectUserLayout 会把它当未知布局）。
  const spaceDir = path.join(DATA_ROOT, "_knowledge-maps", userId);
  if (await fse.pathExists(spaceDir)) {
    const dst = path.join(spaceDir, "settings", "config.json");
    const src = (await fse.pathExists(v1Src)) ? v1Src : legacySrc;
    if ((options.overwrite || !(await fse.pathExists(dst))) && (await fse.pathExists(src))) {
      await fse.ensureDir(path.dirname(dst));
      await fse.copy(src, dst, { overwrite: true });
      changed = true;
    }
  }

  return changed;
}

/**
 * 清掉某用户的全部聊天会话（chat-sessions/，含 _index.json）。
 * 会话覆盖（llm_name/thinking_effort）随会话落盘，跨 attempt 复用同一用户时
 * 必须清掉，否则上一次的覆盖会污染这一次的初始断言（model-seat-switch 实测）。
 * 必须在 `page.goto(?user=...)` **之前**调用（与 ensureUserConfig 同序）。
 *
 * 双布局：旧路径（`<root>/<user>/chat-sessions`）与 V1 路径
 * （`_knowledge-maps/<user>/maps/{mapId}/chat-sessions`）都清。只清旧路径时，
 * V1 用户的残留会话会让用例初始断言挂掉（2026-12-11 全量 e2e 实测）。
 */
export async function clearUserSessions(userId: string): Promise<boolean> {
  let cleared = false;
  const legacyDir = path.join(DATA_ROOT, userId, "chat-sessions");
  if (await fse.pathExists(legacyDir)) {
    await fse.remove(legacyDir);
    cleared = true;
  }
  const mapsDir = path.join(DATA_ROOT, "_knowledge-maps", userId, "maps");
  if (await fse.pathExists(mapsDir)) {
    for (const mapId of await fse.readdir(mapsDir)) {
      const dir = path.join(mapsDir, mapId, "chat-sessions");
      if (await fse.pathExists(dir)) {
        await fse.remove(dir);
        cleared = true;
      }
    }
  }
  return cleared;
}

/**
 * 清掉某用户的所有批次落盘文件（tasks/*.json），使其回到"无存量批次"状态。
 *
 * 双布局：旧路径与 V1 路径（`_knowledge-maps/<user>/maps/{mapId}/tasks`）都清。
 * 只清旧路径时，V1 残留批次会触发 F-R1-13 守卫拦掉 start_batch，用例超时
 * （2026-12-11 全量 e2e：skill-batch-trigger 被 3 个 10-12 月残留批次拦掉）。
 */
export async function clearUserBatches(userId: string): Promise<number> {
  const dirs = [path.join(DATA_ROOT, userId, "tasks")];
  const mapsDir = path.join(DATA_ROOT, "_knowledge-maps", userId, "maps");
  if (await fse.pathExists(mapsDir)) {
    for (const mapId of await fse.readdir(mapsDir)) {
      dirs.push(path.join(mapsDir, mapId, "tasks"));
    }
  }
  let removed = 0;
  for (const dir of dirs) {
    if (!(await fse.pathExists(dir))) continue;
    for (const name of await fse.readdir(dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        await fse.remove(path.join(dir, name));
        removed++;
      } catch {
        // 文件被占用/已删：忽略，用例侧不因清理失败而假红
      }
    }
  }
  return removed;
}

/** 清掉某用户地图里遗留的临时节点（`new-node*` 与 `insertednode*`），返回清掉的数量。 */
export async function clearUserJunkNodes(baseUrl: string, userId: string): Promise<number> {
  const api = `${baseUrl}/api/map/${userId}`;
  const r = await fetch(api).catch(() => null);
  if (!r || !r.ok) return 0;
  const map = (await r.json()) as { nodes?: Record<string, { children?: string[] }> };
  const junk = new Set<string>();
  for (const n of Object.values(map.nodes ?? {})) {
    for (const c of n.children ?? []) {
      if (c.startsWith("new-node") || c.startsWith("insertednode")) junk.add(c);
    }
  }
  if (junk.size === 0) return 0;
  await fetch(`${api}/nodes/batch-delete`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ node_ids: [...junk] }),
  }).catch(() => undefined);
  return junk.size;
}
