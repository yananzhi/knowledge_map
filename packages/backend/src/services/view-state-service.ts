import fse from "fs-extra";
import path from "node:path";
import {
  ViewStateSchema,
  type ViewState,
  type ViewStatePutBody,
} from "@knowledge-world/shared";
import { logWarn } from "./logger.js";

/**
 * View-state Service — 跨端视图状态同步的后端存储（设计见 plan/tmp/2026-09-23-view-state-sync-design.md §4）。
 *
 * - 文件：{dataDir}/{userId}/view-state.json（新文件，无 migrator）
 * - 前端是唯一的写入口；本 service 只做“带服务端时间戳的存取 + 按 scope merge”
 * - 时间戳一律服务端生成（new Date().toISOString），消除客户端时钟漂移
 * - 高频 UI 状态：调用方不得接 git auto-commit
 */
export class ViewStateService {
  private dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  private viewStatePath(userId: string): string {
    return path.join(this.dataDir, userId, "view-state.json");
  }

  /** 读取视图状态；缺失/损坏 → 默认空对象（与 ChatService.readIndex 同模式）。 */
  async readViewState(userId: string): Promise<ViewState> {
    try {
      const raw = await fse.readJson(this.viewStatePath(userId));
      return ViewStateSchema.parse(raw);
    } catch {
      logWarn("view-state-service: readViewState falling back to default", { userId });
      return ViewStateSchema.parse({});
    }
  }

  /**
   * 按 body 实际携带的 scope 更新对应包并刷新其服务端时间戳：
   * - collapsedNodeIds / activeSessionId → 全局包（globalUpdatedAt）
   * - sessionView → bySession[sessionId] 包（updatedAt）
   * 一次 PUT 只推进它碰过的包，未携带的包时间戳不动（LWW 精确性）。
   */
  async putViewState(userId: string, body: ViewStatePutBody): Promise<ViewState> {
    const now = new Date().toISOString();
    const state = await this.readViewState(userId);

    if (body.collapsedNodeIds !== undefined || body.activeSessionId !== undefined) {
      if (body.collapsedNodeIds !== undefined) {
        state.collapsedNodeIds = [...body.collapsedNodeIds];
      }
      if (body.activeSessionId !== undefined) {
        if (body.activeSessionId === null) {
          delete state.activeSessionId;
        } else {
          state.activeSessionId = body.activeSessionId;
        }
      }
      state.globalUpdatedAt = now;
      if (body.clientId !== undefined) state.globalUpdatedBy = body.clientId;
    }

    if (body.sessionView !== undefined) {
      const { sessionId, selectedNodeId, lastPage, activeTabId } = body.sessionView;
      state.bySession[sessionId] = {
        selectedNodeId,
        lastPage,
        activeTabId,
        updatedAt: now,
        ...(body.clientId !== undefined ? { updatedBy: body.clientId } : {}),
      };
    }

    const parsed = ViewStateSchema.parse(state);
    await fse.ensureDir(path.join(this.dataDir, userId));
    await fse.writeJson(this.viewStatePath(userId), parsed, { spaces: 2 });
    return parsed;
  }

  /** 会话删除时顺带清理其视图包（幂等；不存在即 no-op）。 */
  async deleteSessionView(userId: string, sessionId: string): Promise<ViewState> {
    const state = await this.readViewState(userId);
    if (state.bySession[sessionId] !== undefined) {
      delete state.bySession[sessionId];
      const parsed = ViewStateSchema.parse(state);
      await fse.ensureDir(path.join(this.dataDir, userId));
      await fse.writeJson(this.viewStatePath(userId), parsed, { spaces: 2 });
      return parsed;
    }
    return state;
  }
}
