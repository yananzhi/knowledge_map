/** Per-agent-flow 的 tool 执行串行队列。
 *  AI SDK 的 executeTools 使用 Promise.all 并发执行所有 tool call，
 *  本队列让 tool execute 排队串行执行，解决 Guard/LoopBreaker/文件系统竞态问题。 */
export class ToolExecutionQueue {
  private queue: Promise<unknown> = Promise.resolve();

  /** 将 fn 排入队列串行执行，返回 fn 的结果 */
  async enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.queue;
    let resolve!: () => void;
    this.queue = new Promise<void>((r) => { resolve = r; });

    try {
      await prev;
      return await fn();
    } finally {
      resolve();
    }
  }
}
