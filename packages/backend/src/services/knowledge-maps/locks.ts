/**
 * locks.ts — 数据空间/地图锁的**唯一**进程内协调点。
 *
 * 锁顺序（设计 §5.3 / I02.3）：
 *   1. 已登记图的联动写：先按**稳定 ID 排序**取得涉及的地图锁，再操作清单；
 *   2. 只持清单锁的代码**不得**再等待地图锁（清单服务只读写 catalog.json，天然满足）；
 *   3. 同一操作涉及 A、B 两图时，A→B 和 B→A 必须按同一顺序加锁，避免死锁。
 *
 * 实现：每个键一条 Promise 链（前一个完成后再执行下一个），失败不污染链条。
 * 这是进程内串行；跨进程由「数据底座主写进程」约定保证（见 layout-ownership）。
 */

import path from "node:path";

const CATALOG_LOCKS = new Map<string, Promise<unknown>>();
const MAP_LOCKS = new Map<string, Promise<unknown>>();

function chain<T>(registry: Map<string, Promise<unknown>>, key: string, fn: () => Promise<T>): Promise<T> {
  const previous = registry.get(key) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  registry.set(
    key,
    next.catch(() => undefined),
  );
  return next;
}

/** 清单锁：按数据空间串行。 */
export function withCatalogLock<T>(spaceRoot: string, fn: () => Promise<T>): Promise<T> {
  return chain(CATALOG_LOCKS, path.resolve(spaceRoot), fn);
}

function mapLockKey(dataRoot: string, userId: string, mapId: string): string {
  return `${path.resolve(dataRoot)}::${userId}::${mapId}`;
}

/** 单地图锁。 */
export function withMapLock<T>(
  dataRoot: string,
  userId: string,
  mapId: string,
  fn: () => Promise<T>,
): Promise<T> {
  return chain(MAP_LOCKS, mapLockKey(dataRoot, userId, mapId), fn);
}

/**
 * 多地图锁：去重后按 ID 排序**依次**取得，再执行 fn。
 *
 * 依赖地图 ID 的稳定字典序（不是调用方传入顺序），所以 A→B 与 B→A 的并发
 * 请求会按同一顺序排队，不会互相等待对方手里的锁。
 */
export async function withMapLocks<T>(
  dataRoot: string,
  userId: string,
  mapIds: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  const ordered = [...new Set(mapIds)].sort();
  const acquire = async (index: number): Promise<T> => {
    if (index >= ordered.length) return fn();
    return withMapLock(dataRoot, userId, ordered[index], () => acquire(index + 1));
  };
  return acquire(0);
}

/** 测试/诊断用：当前是否有锁链在排队（不暴露具体业务）。 */
export function pendingLockCount(): { catalog: number; map: number } {
  return { catalog: CATALOG_LOCKS.size, map: MAP_LOCKS.size };
}
