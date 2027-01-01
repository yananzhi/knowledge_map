import { useState } from "react";
import { useMapsOptional } from "../../contexts/MapContext.js";
import { apiCreateMap, apiRestoreMap, apiRetryMapMigration } from "../../services/api/maps.js";
import { MapManagerDialog } from "./MapManagerDialog.js";
import { promptDialog } from "../AppDialog/index.js";

/**
 * 当前地图选择器（F02 的最小入口）。
 *
 * - 旧布局（v0/absent）不显示：没有多图可选。
 * - 迁移失败时显示「重试升级」，不再提供切换（数据尚未发布）。
 * - 新建成功后直接切换到新图。
 */
export function MapSelector({ compact = false }: { compact?: boolean }) {
  const mapsContext = useMapsOptional();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [managerOpen, setManagerOpen] = useState(false);

  if (!mapsContext) return null;
  const { userId, layout, maps, currentMapId, migration, blockedMapId, selectMap, refresh } = mapsContext;
  if (layout !== "v1") return null;

  const active = maps.filter((m) => m.status === "active");
  const failed = migration?.status === "failed";

  async function handleRestoreBlocked(): Promise<void> {
    if (!blockedMapId) return;
    setBusy(true);
    setError(null);
    try {
      await apiRestoreMap(userId, blockedMapId);
      selectMap(blockedMapId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "恢复失败");
    } finally {
      setBusy(false);
    }
  }

  if (blockedMapId) {
    const blockedName = maps.find((m) => m.id === blockedMapId)?.name ?? blockedMapId;
    return (
      <div data-testid="map-blocked" style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
        <span style={{ color: "#8a5a00" }}>「{blockedName}」已归档</span>
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleRestoreBlocked()}
          data-testid="map-blocked-restore"
          style={{ height: 22, padding: "0 8px", fontSize: 11, borderRadius: 4, border: "1px solid #4a90d9", background: "#fff", color: "#4a90d9", cursor: "pointer" }}
        >
          恢复地图
        </button>
        <button
          type="button"
          disabled={busy || !currentMapId}
          onClick={() => currentMapId && selectMap(currentMapId)}          style={{ height: 22, padding: "0 8px", fontSize: 11, borderRadius: 4, border: "1px solid #ccc", background: "#fff", cursor: "pointer" }}
        >
          返回可用地图
        </button>
        {error && <span style={{ color: "#c62828" }}>{error}</span>}
      </div>
    );
  }

  async function handleCreate(): Promise<void> {
    const name = await promptDialog({
      title: "新建地图",
      message: "请输入新地图名称",
      placeholder: "新地图名称",
    });
    if (!name?.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const created = await apiCreateMap(userId, name.trim());
      selectMap(created.map.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleRetry(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await apiRetryMapMigration(userId);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "重试失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      data-testid="map-selector"
      // 不能收缩：TabBar 的右侧槽位是固定内容，可滚动的是标签区（flex:1 + minWidth:0）。
      // 若这里允许 shrink，标签区会把选择器压到 1x 宽，按钮溢出到聊天面板下面
      //（实测 1386px 窗口下「管理」按钮落到聊天面板标题上，点不到）。
      style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}
      title={error ?? undefined}
    >
      {failed ? (
        <button
          type="button"
          onClick={() => void handleRetry()}
          disabled={busy}
          data-testid="map-migration-retry"
          style={{
            height: 22,
            padding: "0 8px",
            fontSize: 11,
            borderRadius: 4,
            border: "1px solid #e0a000",
            background: "#fff8e1",
            color: "#8a5a00",
            cursor: busy ? "wait" : "pointer",
          }}
        >
          旧图升级失败 · 重试
        </button>
      ) : (
        <>
          <select
            aria-label="当前地图"
            data-testid="map-selector-select"
            value={currentMapId ?? ""}
            onChange={(e) => {
              const next = e.target.value;
              if (next && next !== currentMapId) selectMap(next);
            }}
            style={{
              height: 22,
              maxWidth: compact ? 96 : 160,
              fontSize: 12,
              borderRadius: 4,
              border: "1px solid #ccc",
              background: "#fff",
              padding: "0 4px",
            }}
          >
            {active.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => void handleCreate()}
            disabled={busy}
            aria-label="新建地图"
            title="新建地图"
            data-testid="map-create"
            style={{
              width: 22,
              height: 22,
              borderRadius: 4,
              border: "1px solid #ccc",
              background: "#fff",
              cursor: busy ? "wait" : "pointer",
              fontSize: 14,
              lineHeight: "18px",
              padding: 0,
            }}
          >
            ＋
          </button>
          <button
            type="button"
            onClick={() => setManagerOpen(true)}
            aria-label="管理地图"
            title="管理地图"
            data-testid="map-manage"
            style={{
              height: 22,
              padding: "0 6px",
              borderRadius: 4,
              border: "1px solid #ccc",
              background: "#fff",
              cursor: "pointer",
              fontSize: 11,
            }}
          >
            管理
          </button>
          {managerOpen && <MapManagerDialog onClose={() => setManagerOpen(false)} />}
        </>
      )}
    </div>
  );
}
