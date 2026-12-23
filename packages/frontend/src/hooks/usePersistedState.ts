import { useState, useEffect, useCallback, useRef } from "react";

/**
 * 写持久化值：null/undefined 删 key，不写字符串。
 * 否则挂载 effect 会把 null 默认写成 truthy 的 "null"，读方 `if (stored)` 会误判为
 * “有持久化值”（initialZoom 因此永远走不到默认分支）。读方“key 不存在”即回
 * defaultValue，语义与之前等价。
 */
function persistValue(key: string, v: unknown): void {
  try {
    if (v === null || v === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(v));
  } catch { /* ignore quota/private mode */ }
}

function readPersistedValue<T>(key: string, defaultValue: T): T {
  try {
    const stored = localStorage.getItem(key);
    if (stored === null) return defaultValue;
    return JSON.parse(stored) as T;
  } catch {
    return defaultValue;
  }
}

export function usePersistedState<T>(
  key: string,
  defaultValue: T,
  options?: { throttleMs?: number }
): [T, React.Dispatch<React.SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => readPersistedValue(key, defaultValue));
  // 同一个组件实例的 key 会随当前地图切换（例如 knowledge-world:map:<mapId>:tabs /
  // collapsedNodeIds）。状态必须跟随 key 重新读取，否则旧图的值会被写进新图的键
  //（切图后 B 图「折叠」A 图的节点 / 标签页串图）。
  const [stateKey, setStateKey] = useState(key);
  if (stateKey !== key) {
    setStateKey(key);
    setValue(readPersistedValue(key, defaultValue));
  }

  const lastWriteRef = useRef(0);
  const pendingRef = useRef<{ value: T; timer: ReturnType<typeof setTimeout> | null }>({ value, timer: null });
  const throttleMs = options?.throttleMs ?? 0;

  const writeToStorage = useCallback(
    (v: T) => {
      if (throttleMs <= 0) {
        persistValue(key, v);
        return;
      }
      const now = Date.now();
      const elapsed = now - lastWriteRef.current;
      pendingRef.current.value = v;
      if (elapsed >= throttleMs) {
        lastWriteRef.current = now;
        persistValue(key, v);
      } else {
        // Schedule a flush for the remaining throttle window
        if (!pendingRef.current.timer) {
          pendingRef.current.timer = setTimeout(() => {
            lastWriteRef.current = Date.now();
            persistValue(key, pendingRef.current.value);
            pendingRef.current.timer = null;
          }, throttleMs - elapsed);
        }
      }
    },
    [key, throttleMs]
  );

  // Write to localStorage on state change
  useEffect(() => {
    writeToStorage(value);
  }, [value, writeToStorage]);

  // Cleanup pending timer on unmount
  useEffect(() => {
    return () => {
      if (pendingRef.current.timer) {
        clearTimeout(pendingRef.current.timer);
        // Flush final value
        persistValue(key, pendingRef.current.value);
        pendingRef.current.timer = null;
      }
    };
  }, [key]);

  // Sync from other tabs via storage event
  useEffect(() => {
    const handler = (e: StorageEvent) => {
      if (e.key !== key) return;
      try {
        const next = e.newValue === null ? defaultValue : (JSON.parse(e.newValue) as T);
        setValue(next);
      } catch {
        setValue(defaultValue);
      }
    };
    window.addEventListener("storage", handler);
    return () => window.removeEventListener("storage", handler);
  }, [key, defaultValue]);

  return [value, setValue];
}
