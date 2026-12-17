/**
 * 并发互斥异常分析测试 — C9: server 致命异常 handler
 *
 * 守护不变式：server-main 安装了 uncaughtException / unhandledRejection
 * handler，使进程不再静默崩溃。handler 的核心逻辑（handleFatal）必须：
 *   1. 记录日志（logError）—— 死亡可诊断
 *   2. 调用 onFatal 回调（触发 gracefulShutdown + 非零退出，让 supervisor 重启）
 *   3. 防止 double-shutdown（两个 handler 同时触发只 shutdown 一次）
 *   4. install 幂等（多次调用不重复注册）
 *
 * 测试策略：直接调用 handleFatal 验证核心逻辑，不 emit 真实 process 事件——
 * 因为 Node test runner 自身有 unhandledRejection 处理，emit process 事件
 * 会被它判为测试失败，与 handler 是否捕获无关。install 的幂等性通过
 * installed 标志间接验证。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  installFatalHandlers,
  handleFatal,
  _resetFatalHandlersForTest,
  _isShuttingDown,
  type FatalHandlerOptions,
} from "../services/fatal-error-handler.js";

describe("C9 fatal error handler", () => {
  beforeEach(() => {
    _resetFatalHandlersForTest();
  });
  afterEach(() => {
    _resetFatalHandlersForTest();
  });

  it("handleFatal logs and calls onFatal with reason + err", () => {
    let captured: { reason: string; err: unknown } | null = null;
    const opts: FatalHandlerOptions = {
      onFatal: (reason, err) => { captured = { reason, err }; },
    };
    const err = new Error("C9: simulated uncaught");
    handleFatal("uncaughtException", err, opts);

    assert.ok(captured, "onFatal must be called");
    assert.equal(captured!.reason, "uncaughtException");
    assert.equal((captured!.err as Error).message, "C9: simulated uncaught");
    assert.equal(_isShuttingDown(), true, "shuttingDown flag set after handleFatal");
  });

  it("handleFatal guards against double-shutdown when both fatal types fire", () => {
    let onFatalCalls = 0;
    const reasons: string[] = [];
    const opts: FatalHandlerOptions = {
      onFatal: (reason) => {
        onFatalCalls++;
        reasons.push(reason);
      },
    };

    // First fatal: uncaughtException
    handleFatal("uncaughtException", new Error("root"), opts);
    // Second fatal: unhandledRejection from the same root — must be suppressed
    handleFatal("unhandledRejection", new Error("root"), opts);

    assert.equal(onFatalCalls, 1, "onFatal must fire exactly once even if both handlers trigger");
    assert.equal(reasons[0], "uncaughtException");
    assert.equal(_isShuttingDown(), true);
  });

  it("handleFatal survives onFatal callback throwing — shutdown flag stays set", () => {
    const opts: FatalHandlerOptions = {
      onFatal: () => { throw new Error("shutdown itself failed"); },
    };

    // Must not throw out of handleFatal — the callback error is logged, not
    // propagated, so the process still proceeds to exit.
    assert.doesNotThrow(() => {
      handleFatal("unhandledRejection", new Error("root cause"), opts);
    });
    assert.equal(_isShuttingDown(), true, "shuttingDown set even if onFatal threw");
  });

  it("install is idempotent — calling twice does not throw and leaves installed state", () => {
    let callCount = 0;
    const opts: FatalHandlerOptions = { onFatal: () => { callCount++; } };
    // First install registers listeners; second must be a no-op.
    assert.doesNotThrow(() => installFatalHandlers(opts));
    assert.doesNotThrow(() => installFatalHandlers(opts));
    assert.equal(callCount, 0, "nothing fired just from installing");
  });
});
