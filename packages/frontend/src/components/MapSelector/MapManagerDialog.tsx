import { useState } from "react";
import type { MapSummary } from "@knowledge-world/shared";
import { useMaps } from "../../contexts/MapContext.js";
import { OperationHistoryDialog } from "./OperationHistoryDialog.js";
import {
  apiArchiveMap,
  apiCreateMap,
  apiImportLegacyMap,
  apiPreviewLegacyImport,
  apiRenameMap,
  apiRestoreMap,
} from "../../services/api/maps.js";
import { isDesktopMode } from "../../services/config.js";
import { confirmDialog, promptDialog } from "../AppDialog/index.js";

/**
 * 地图管理面板（F02 最小实现）：列出全部地图，支持新建、改名、归档、恢复。
 *
 * 归档图不可打开；恢复后可切换。所有写操作成功后刷新清单。
 */
export function MapManagerDialog({ onClose }: { onClose: () => void }) {
  const { userId, maps, currentMapId, selectMap, refresh } = useMaps();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  async function run(id: string, fn: () => Promise<unknown>): Promise<void> {
    setBusyId(id);
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败");
    } finally {
      setBusyId(null);
    }
  }

  async function handleCreate(): Promise<void> {
    const name = await promptDialog({
      title: "新建地图",
      message: "请输入新地图名称",
      placeholder: "新地图名称",
    });
    if (!name?.trim()) return;
    await run("__create__", async () => {
      const created = await apiCreateMap(userId, name.trim());
      selectMap(created.map.id);
    });
  }

  async function handleRename(map: MapSummary): Promise<void> {
    const name = await promptDialog({
      title: "重命名地图",
      message: "请输入新的地图名称",
      defaultValue: map.name,
      placeholder: "地图名称",
    });
    if (!name?.trim() || name.trim() === map.name) return;
    await run(map.id, () => apiRenameMap(userId, map.id, name.trim()));
  }

  async function handleArchive(map: MapSummary): Promise<void> {
    const ok = await confirmDialog({
      title: "归档地图",
      message: `归档「${map.name}」？归档后不能打开，可随时恢复。`,
      confirmLabel: "归档",
      tone: "warning",
    });
    if (!ok) return;
    await run(map.id, () => apiArchiveMap(userId, map.id));
  }

  function handleRestore(map: MapSummary): void {
    void run(map.id, () => apiRestoreMap(userId, map.id));
  }

  /**
   * F05：从另一份旧数据底座接入一张完整地图副本。
   *
   * 先只读预览（节点/页面/会话/任务/Git），用户确认后再复制发布；
   * 源目录全程只读。传入数据根时列出候选子目录，避免盲猜。
   */
  async function handleImportDirectory(): Promise<void> {
    // Electron 下用原生目录选择器（只返回路径，不切换数据底座）；浏览器/服务端手填路径。
    const electronWindow = window as unknown as {
      electronAPI?: { pickDirectory?: () => Promise<string | null> };
    };
    const picked = isDesktopMode()
      ? ((await electronWindow.electronAPI?.pickDirectory?.()) ?? null)
      : await promptDialog({
          title: "接入已有数据目录",
          message: "要接入的旧数据目录（绝对路径）",
          placeholder: "/path/to/data/default",
        });
    if (!picked?.trim()) return;
    const source = picked.trim();
    setBusyId("__import__");
    setError(null);
    try {
      const preview = await apiPreviewLegacyImport(userId, source);
      if (preview.requires_selection) {
        const listing = preview.candidates.map((candidate) => candidate.path).join("\n");
        setError(
          preview.candidates.length > 0
            ? `该目录下有多张地图，请直接填写具体子目录：\n${listing}`
            : "该目录下没有找到 map.json，无法接入。",
        );
        return;
      }
      const lines = [
        `名称：${preview.map_name}`,
        `业务数据版本：V${preview.business_version}`,
        `节点：${preview.node_count} 个，页面：${preview.page_count} 个`,
        `会话：${preview.session_count}，任务：${preview.task_count}`,
        `Git 历史：${preview.has_git ? "有" : "无"}`,
        "共享设置（模型/密钥）继续使用当前数据空间；源目录保持不变。",
      ];
      const ok = await confirmDialog({
        title: "确认接入地图",
        message: `接入为一张新地图？\n\n${lines.join("\n")}`,
        confirmLabel: "确认接入",
      });
      if (!ok) return;
      const created = await apiImportLegacyMap(userId, preview.source_dir);
      await refresh();
      selectMap(created.map.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "接入失败");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div
      data-testid="map-manager"
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.25)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          width: 380,
          maxWidth: "92vw",
          maxHeight: "80vh",
          overflow: "auto",
          background: "#fff",
          borderRadius: 8,
          boxShadow: "0 8px 30px rgba(0,0,0,0.2)",
          padding: 16,
          fontSize: 13,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", marginBottom: 12 }}>
          <strong style={{ flex: 1, fontSize: 15 }}>地图管理</strong>
          <button type="button" onClick={onClose} aria-label="关闭" style={{ border: "none", background: "none", fontSize: 18, cursor: "pointer" }}>
            ×
          </button>
        </div>

        {error && (
          <div style={{ color: "#c62828", marginBottom: 8, whiteSpace: "pre-line" }} data-testid="map-manager-error">
            {error}
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {maps.map((map) => (
            <div
              key={map.id}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                padding: "6px 8px",
                border: "1px solid #eee",
                borderRadius: 6,
                background: map.id === currentMapId ? "#f3f8ff" : "#fff",
              }}
            >
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {map.name}
                {map.legacy ? "（原图）" : ""}
                {map.status === "archived" ? "（已归档）" : ""}
              </span>
              {map.status === "active" ? (
                <>
                  <button type="button" disabled={busyId !== null} onClick={() => void handleRename(map)} style={btnStyle}>
                    改名
                  </button>
                  <button
                    type="button"
                    disabled={busyId !== null || map.is_compat}
                    title={map.is_compat ? "兼容图不能归档（旧入口需要落点）" : undefined}
                    onClick={() => void handleArchive(map)}
                    style={btnStyle}
                  >
                    归档
                  </button>
                </>
              ) : (
                <button type="button" disabled={busyId !== null} onClick={() => handleRestore(map)} style={btnStyle}>
                  恢复
                </button>
              )}
            </div>
          ))}
        </div>

        <button
          type="button"
          disabled={busyId !== null}
          onClick={() => void handleCreate()}
          data-testid="map-manager-create"
          style={{ ...btnStyle, marginTop: 12, padding: "6px 10px", borderColor: "#4a90d9", color: "#4a90d9" }}
        >
          ＋ 新建地图
        </button>
        <button
          type="button"
          disabled={busyId !== null}
          onClick={() => void handleImportDirectory()}
          data-testid="map-manager-import"
          style={{ ...btnStyle, marginTop: 6, padding: "6px 10px", borderColor: "#4a90d9", color: "#4a90d9" }}
        >
          接入已有数据目录
        </button>
        <button
          type="button"
          onClick={() => setHistoryOpen(true)}
          data-testid="map-manager-history"
          style={{ ...btnStyle, marginTop: 6, padding: "6px 10px", borderColor: "#4a90d9", color: "#4a90d9" }}
        >
          操作记录
        </button>
      </div>
      {historyOpen && (
        <OperationHistoryDialog
          open
          onClose={() => setHistoryOpen(false)}
          onChanged={() => void refresh()}
        />
      )}
    </div>
  );
}

const btnStyle: React.CSSProperties = {
  height: 24,
  padding: "0 8px",
  fontSize: 12,
  borderRadius: 4,
  border: "1px solid #ccc",
  background: "#fff",
  cursor: "pointer",
  flexShrink: 0,
};
