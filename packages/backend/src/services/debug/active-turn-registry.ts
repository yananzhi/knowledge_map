/**
 * 应用层显式中止通道 — 活跃 turn 注册表（进程内，不落盘）。
 *
 * 动机：chat 的「停止生成」原来只依赖一条物理链路——前端 fetch.abort() →
 * TCP 拆连 → 后端 req.raw.on("close") → AbortController.abort()。该链路在
 * HTTP/2、反向代理、Electron 下不可靠，导致「点了停止后台还在跑」。
 *
 * 本注册表让后端可以按 (userId, sessionId)（前端只有 sessionId）或 traceId
 * （debug 页面）主动找到 in-flight turn 的 AbortController 并 abort——显式
 * 命令独立于连接存活，代理/HTTP2/关页面场景全部穿透。
 *
 * 生命周期（见 plan/tmp/2026-08-12-chat-abort-application-channel.md）：
 *   - 排队阶段（等写锁）就 register（此时 traceId 未知，sessionId 已知）
 *   - agent-flow "start" 生命周期事件里 attachTraceId(traceId)
 *   - turn 结束（正常/错误/abort 任一路径）统一 dispose()
 *
 * 与 turnRegistry 的关系：turnRegistry 是诊断快照（只读）；本注册表是
 * 控制通道（持 AbortController）。同一 turn 在两个注册表各有一条记录。
 */

/**
 * 取消链路可观测性（[abort] 前缀日志）：registry 是「前端 abort → 后端停止」
 * 链路的枢纽——register / attachTraceId / abort 命中 / dispose 都留痕，配合
 * chat-send-routes 的注册点日志与 agent-flow 的 stream_aborted，可以完整
 * 回放一次取消：哪个 turn 被谁（sessionId 还是 traceId）在何时 abort。
 * 排查「点了停止但没停」时：grep "[abort]" 得到每次取消的完整时间线。
 */
import { logInfo, logWarn } from "../logger.js";

export interface ActiveTurnEntryInput {
  readonly userId: string;
  readonly sessionId: string | null;
  readonly controller: AbortController;
}

export interface ActiveTurnEntry extends ActiveTurnEntryInput {
  /** 自增内部 ID，唯一标识注册表中的一个 entry（dispose 后 ID 不重用）。 */
  readonly id: number;
  /** traceId（agent-flow start 事件到达前为 null；此后可被 abortByTraceId 命中）。 */
  traceId: string | null;
  /** 是否已获得写锁开始执行（chat-send 路由在 lock acquired 时调用 markRunning()）。
   *  用于 turn 状态查询（idle/queued/running）区分排队与在跑。 */
  running: boolean;
  /** 标记 turn 已开始执行（获得写锁）。幂等；dispose 后调用无害。 */
  markRunning(): void;
  /** 挂上 traceId（agent-flow start 事件到达后调用一次）。 */
  attachTraceId(traceId: string): void;
  /** 从注册表移除。幂等（重复调用无害）。 */
  dispose(): void;
  /** 注册时刻（epoch ms），用于 debug/调试。 */
  readonly startedAt: number;
}

interface EntryState extends ActiveTurnEntry {
  _disposed: boolean;
}

const SESSION_KEY_SEP = "\u0000";

function sessionKey(userId: string, sessionId: string): string {
  return `${userId}${SESSION_KEY_SEP}${sessionId}`;
}

export class ActiveTurnRegistry {
  private nextId = 1;
  private readonly entries = new Map<number, EntryState>();
  /** (userId \0 sessionId) → entries。同 session 可同时有多个活跃 turn
   *  （一个在跑 + 排队中），数组按注册顺序。 */
  private readonly byUserSession = new Map<string, EntryState[]>();
  /** traceId → entry。traceId 在 agent-flow start 事件后才可查。 */
  private readonly byTraceId = new Map<string, EntryState>();

  /** 注册一个活跃 turn。返回 entry 句柄（attachTraceId / dispose）。 */
  register(input: ActiveTurnEntryInput): ActiveTurnEntry {
    const state: EntryState = {
      id: this.nextId++,
      userId: input.userId,
      sessionId: input.sessionId,
      traceId: null,
      running: false,
      controller: input.controller,
      startedAt: Date.now(),
      _disposed: false,
      markRunning: () => {
        if (state._disposed) return;
        if (state.running) return;
        state.running = true;
        logInfo("[abort] registry markRunning", {
          entryId: state.id, userId: state.userId, sessionId: state.sessionId, traceId: state.traceId,
        });
      },
      attachTraceId: (traceId: string) => {
        if (state._disposed) return;
        state.traceId = traceId;
        this.byTraceId.set(traceId, state);
        logInfo("[abort] registry attachTraceId", {
          entryId: state.id, userId: state.userId, sessionId: state.sessionId, traceId,
        });
      },
      dispose: () => this.remove(state),
    };
    this.entries.set(state.id, state);
    if (state.sessionId !== null) {
      const key = sessionKey(state.userId, state.sessionId);
      const list = this.byUserSession.get(key) ?? [];
      list.push(state);
      this.byUserSession.set(key, list);
    }
    logInfo("[abort] registry register", {
      entryId: state.id, userId: state.userId, sessionId: state.sessionId,
      signalAlreadyAborted: state.controller.signal.aborted,
    });
    return state;
  }

  /** 按 (userId, sessionId) 查询 turn 状态（多页面一致性轮询）。
   *  idle（无活跃 turn）| queued（已注册未开始）| running（已开始执行）。
   *  只读，不抛错。 */
  statusByUserSession(userId: string, sessionId: string): "idle" | "queued" | "running" {
    if (!sessionId) return "idle";
    const list = this.byUserSession.get(sessionKey(userId, sessionId));
    if (!list || list.length === 0) return "idle";
    const active = list.filter((s) => !s._disposed);
    if (active.length === 0) return "idle";
    return active.some((s) => s.running) ? "running" : "queued";
  }

  /** 按 (userId, sessionId) 中止所有匹配的活跃 turn（在跑的 + 排队的）。
   *  幂等：无匹配返回 { count: 0 }，不抛错。 */
  abortByUserSession(userId: string, sessionId: string): { count: number } {
    if (!sessionId) return { count: 0 };
    const list = this.byUserSession.get(sessionKey(userId, sessionId));
    if (!list || list.length === 0) {
      logInfo("[abort] registry abortByUserSession miss", { userId, sessionId });
      return { count: 0 };
    }
    for (const state of [...list]) {
      if (!state._disposed) state.controller.abort();
    }
    const count = list.filter((s) => !s._disposed).length;
    logInfo("[abort] registry abortByUserSession hit", {
      userId, sessionId, count,
      traceIds: list.filter((s) => !s._disposed).map((s) => s.traceId),
    });
    return { count };
  }

  /** 按 traceId 中止匹配的活跃 turn（debug 页面通道）。幂等。 */
  abortByTraceId(traceId: string): { count: number } {
    if (!traceId) return { count: 0 };
    const state = this.byTraceId.get(traceId);
    if (!state || state._disposed) {
      logInfo("[abort] registry abortByTraceId miss", { traceId });
      return { count: 0 };
    }
    state.controller.abort();
    logInfo("[abort] registry abortByTraceId hit", {
      entryId: state.id, userId: state.userId, sessionId: state.sessionId, traceId,
    });
    return { count: 1 };
  }

  /** 活跃 turn 的只读快照（调试用）。 */
  snapshot(): Array<ActiveTurnEntry> {
    return Array.from(this.entries.values(), (s) => ({
      id: s.id,
      userId: s.userId,
      sessionId: s.sessionId,
      traceId: s.traceId,
      running: s.running,
      controller: s.controller,
      startedAt: s.startedAt,
      markRunning: s.markRunning,
      attachTraceId: s.attachTraceId,
      dispose: s.dispose,
    }));
  }

  /** 清空注册表（测试/进程重启兜底）。 */
  clear(): void {
    this.entries.clear();
    this.byUserSession.clear();
    this.byTraceId.clear();
  }

  private remove(state: EntryState): void {
    if (state._disposed) return;
    state._disposed = true;
    logInfo("[abort] registry dispose", {
      entryId: state.id, userId: state.userId, sessionId: state.sessionId, traceId: state.traceId,
      signalAborted: state.controller.signal.aborted,
    });
    this.entries.delete(state.id);
    if (state.sessionId !== null) {
      const key = sessionKey(state.userId, state.sessionId);
      const list = this.byUserSession.get(key);
      if (list) {
        const idx = list.indexOf(state);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) this.byUserSession.delete(key);
      }
    }
    if (state.traceId !== null) {
      this.byTraceId.delete(state.traceId);
    }
  }
}

/** 进程级单例。chat-send 路由负责 register / attachTraceId / dispose；
 *  abort 路由负责 abortByUserSession / abortByTraceId。内存态，重启即空。 */
export const activeTurnRegistry = new ActiveTurnRegistry();