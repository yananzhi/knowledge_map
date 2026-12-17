/**
 * chat-local-keys.ts — 聊天本机指针的按图分桶。
 *
 * 背景：后端会话按 `<space>/maps/<mapId>/chat-sessions/` 隔离，会话文件自带
 * `map_id` 归属；但前端 last-session 指针曾是全局 key
 * （`study_ai_last_session_<host>`），切图重载后会拿旧图的 sessionId 去新图里
 * 查——注定 404，还会把指针洗掉（切回去也恢复不了）。更糟的是会话 ID 只是
 * 时间戳+计数器，两图理论上可出现同 ID 不同内容的会话，全局指针会读串。
 *
 * 约定：
 * - 有地图（V1）：`study_ai_last_session_<host>_<mapId>`，各图独立；
 * - 无地图（V0/旧布局/无 Provider 的测试）：沿用全局 legacy key，零回归；
 * - 升级认领：分桶首次为空时领养 legacy 值并透写（marker 保证只领一次，
 *   会话删除后不清 marker 即可防复活；legacy 本体不动，其它图仍可领养）。
 *
 * 全函数 try/catch：隐私模式 localStorage 写抛错时退化为空，不炸 UI。
 */

function legacyKey(): string {
  return `study_ai_last_session_${window.location.hostname}`;
}

/** 本图 last-session 指针的存储 key（null = legacy 全局 key）。 */
export function lastSessionKey(mapId: string | null): string {
  const base = legacyKey();
  return mapId ? `${base}_${mapId}` : base;
}

/**
 * 读本图上次会话。分桶命中直接返回；分桶空且有地图时一次性领养 legacy。
 * mapId 为 null 时只读 legacy（V0/测试行为不变）。
 */
export function resolveLastSessionId(mapId: string | null): string | null {
  try {
    const key = lastSessionKey(mapId);
    const direct = window.localStorage.getItem(key);
    if (direct) return direct;
    if (!mapId) return null;
    const adoptedKey = `${key}:adopted`;
    if (window.localStorage.getItem(adoptedKey)) return null;
    window.localStorage.setItem(adoptedKey, "1");
    const legacy = window.localStorage.getItem(legacyKey());
    if (legacy) window.localStorage.setItem(key, legacy);
    return legacy;
  } catch {
    return null;
  }
}

/** 写本图上次会话（null 地图写 legacy）。 */
export function writeLastSessionId(mapId: string | null, sessionId: string): void {
  try {
    window.localStorage.setItem(lastSessionKey(mapId), sessionId);
  } catch {
    // 隐私模式：仅本会话生效（与 MapContext 存储策略一致）
  }
}

/** 清本图上次会话（不清 legacy：其它图的首登领养还用它）。 */
export function clearLastSessionId(mapId: string | null): void {
  try {
    window.localStorage.removeItem(lastSessionKey(mapId));
  } catch {
    // 忽略：下次 resolve 命中已删会话会再清一次
  }
}
