import { useTranslation } from "react-i18next";
import { SettingsPanel } from "../SettingsPanel/SettingsPanel.js";
import { HistoryPanel } from "../HistoryPanel/HistoryPanel.js";
import { ProfilePanel } from "../ProfilePanel/ProfilePanel.js";
import { LearningPlanPanel } from "../LearningPlanPanel/LearningPlanPanel.js";
import { SkillsPanel } from "../SkillsPanel/SkillsPanel.js";
import { ImportModal } from "../ImportModal/ImportModal.js";
import { ExportPreviewDialog } from "../ExportPreviewDialog/ExportPreviewDialog.js";
import { TransferModal } from "../TransferModal/TransferModal.js";
import { NodeSearch } from "../NodeSearch/NodeSearch.js";
import { GuidancePopover } from "../GuidancePopover/GuidancePopover.js";
import { PrivacyPolicy } from "../PrivacyPolicy/PrivacyPolicy.js";
import { SelectionMenu } from "../SelectionMenu/SelectionMenu.js";
import { TrashLauncher } from "../TrashPanel/TrashLauncher.js";
import { getCurrentMapId } from "../../services/map-scope.js";
import type { LayoutViewProps } from "./types.js";

/**
 * Overlays shared by both the desktop and mobile layout branches: the confirm
 * delete dialog, the preview-revert confirmation, the revert warnings toast,
 * the Settings / History / Import modals, the node search, the guidance
 * popover, the privacy/EULA modal, and the (desktop-controlled) update dialog.
 *
 * Behaviour is identical to the previous inline `sharedOverlays` fragment in
 * Layout.tsx; only the location changed.
 */
export function SharedOverlays({
  isMobile,
  confirmDeleteOpen,
  setConfirmDeleteOpen,
  selectedNodeIds,
  deleting,
  handleBatchDelete,
  previewRevertTarget,
  setPreviewRevertTarget,
  previewReverting,
  previewRevertWarnings,
  setPreviewRevertWarnings,
  handlePreviewRevert,
  settingsOpen,
  setSettingsOpen,
  settingsLlmTarget,
  profileOpen,
  setProfileOpen,
  learningPlansOpen,
  setLearningPlansOpen,
  skillsOpen,
  setSkillsOpen,
  setMobileView,
  chatPanelRef,
  policyModalType,
  setPolicyModalType,
  policyModalOpen,
  setPolicyModalOpen,
  historyOpen,
  setHistoryOpen,
  importModalOpen,
  setImportModalOpen,
  exportPreview,
  exportingPreview,
  closeExportPreview,
  confirmExportPreview,
  handleImportComplete,
  transferNodeId,
  closeTransferModal,
  transferRequest,
  closeTransferRequest,
  handleTransferRequestComplete,
  handleOpenPreviewTab,
  refreshMap,
  selectedNodeId,
  searchOpen,
  setSearchOpen,
  knowledgeMapRef,
  handleSearchSelect,
  handleSearchNoteOpen,
  handleSearchContentSelect,
  searchNotice,
  handlePlanGotoNode,
  mapRefreshKey,
  onSearchContent,
  guidancePopover,
  setGuidancePopover,
  handleGuidanceWordClick,
  gitAvailable,
  sidebarPinned,
  setSidebarPinned,
}: LayoutViewProps) {
  const { t } = useTranslation();

  return (
    <>
      {/* Confirm delete dialog */}
      {confirmDeleteOpen && (
        <div
          style={{
            position: "fixed", inset: 0, zIndex: 1000,
            background: "rgba(0,0,0,0.35)", display: "flex",
            alignItems: isMobile ? "flex-end" : "center",
            justifyContent: "center",
          }}
          onClick={() => setConfirmDeleteOpen(false)}
        >
          <div
            style={{
              background: "#fff",
              borderRadius: isMobile ? "16px 16px 0 0" : 8,
              padding: 24,
              minWidth: isMobile ? undefined : 320,
              width: isMobile ? "100%" : undefined,
              maxWidth: isMobile ? 400 : undefined,
              boxShadow: "0 4px 24px rgba(0,0,0,0.2)",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ fontSize: 16, fontWeight: 600, marginBottom: 12 }}>
              {t("layout.confirmDelete")}
            </div>
            <div style={{ fontSize: 14, color: "#555", marginBottom: 20 }}>
              {selectedNodeIds.size > 0
                ? t("layout.confirmDeleteDesc", { count: selectedNodeIds.size })
                : t("layout.noNodesSelected")}
            </div>
            <div style={{ display: "flex", justifyContent: isMobile ? "center" : "flex-end", gap: 8 }}>
              <button
                onClick={() => setConfirmDeleteOpen(false)}
                disabled={deleting}
                style={{
                  padding: "10px 24px", border: "1px solid #ddd", borderRadius: 4,
                  background: "#fff", cursor: "pointer", fontSize: 14,
                  minHeight: 44,
                }}
              >
                {t("common.cancel")}
              </button>
              <button
                onClick={handleBatchDelete}
                disabled={deleting || selectedNodeIds.size === 0}
                style={{
                  padding: "10px 24px", border: "none", borderRadius: 4,
                  background: deleting ? "#ccc" : "#d32f2f", color: "#fff",
                  cursor: deleting ? "not-allowed" : "pointer", fontSize: 14,
                  fontWeight: 600, minHeight: 44,
                }}
              >
                {deleting ? t("layout.deleting") : t("layout.confirmDelete")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Preview revert confirmation dialog */}
      {previewRevertTarget && (
        <div
          style={{
            position: "fixed", inset: 0, zIndex: 1000,
            background: "rgba(0,0,0,0.35)", display: "flex",
            alignItems: isMobile ? "flex-end" : "center",
            justifyContent: "center",
          }}
          onClick={() => setPreviewRevertTarget(null)}
        >
          <div
            style={{
              background: "#fff",
              borderRadius: isMobile ? "16px 16px 0 0" : 8,
              padding: 24,
              minWidth: isMobile ? undefined : 320,
              width: isMobile ? "100%" : undefined,
              maxWidth: isMobile ? 400 : undefined,
              boxShadow: "0 4px 24px rgba(0,0,0,0.2)",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ fontSize: 16, fontWeight: 600, marginBottom: 12 }}>
              ⚠️ {t("layout.confirmRevert")}
            </div>
            <div style={{ fontSize: 14, color: "#555", textAlign: "center", marginBottom: 8 }}>
              {t("layout.revertTo")}: {previewRevertTarget.title}
            </div>
            <div style={{ fontSize: 13, color: "#777", marginBottom: 20 }}>
              {t("layout.revertNote")}
            </div>
            <div style={{ display: "flex", justifyContent: "center", gap: 8 }}>
              <button
                onClick={() => setPreviewRevertTarget(null)}
                disabled={previewReverting}
                style={{
                  padding: "10px 24px", border: "1px solid #ddd", borderRadius: 4,
                  background: "#fff", cursor: "pointer", fontSize: 14,
                  minHeight: 44,
                }}
              >
                {t("common.cancel")}
              </button>
              <button
                onClick={handlePreviewRevert}
                disabled={previewReverting}
                style={{
                  padding: "10px 24px", border: "none", borderRadius: 4,
                  background: previewReverting ? "#ccc" : "#e65100", color: "#fff",
                  cursor: previewReverting ? "not-allowed" : "pointer", fontSize: 14,
                  fontWeight: 600, minHeight: 44,
                }}
              >
                {previewReverting ? t("layout.reverting") : t("layout.confirmRevert")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Revert warnings toast */}
      {previewRevertWarnings.length > 0 && (
        <div
          style={{
            position: "fixed",
            bottom: 16,
            ...(isMobile
              ? { left: 16, right: 16 }
              : { right: 16 }),
            zIndex: 1000,
            background: "#fff8e1", border: "1px solid #ffe082", borderRadius: 6,
            padding: "10px 14px", maxWidth: isMobile ? "calc(100vw - 32px)" : 400,
            boxShadow: "0 2px 12px rgba(0,0,0,0.15)",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: "#e65100" }}>⚠️ {t("layout.revertWarningsTitle")}</span>
            <button onClick={() => setPreviewRevertWarnings([])} aria-label={t("common.close")} style={{ border: "none", background: "transparent", cursor: "pointer", fontSize: 16, color: "#999", lineHeight: 1, minHeight: 44, minWidth: 44 }}>×</button>
          </div>
          {previewRevertWarnings.map((w, i) => (
            <div key={i} style={{ fontSize: 11, color: "#e65100", marginBottom: 2 }}>• {w}</div>
          ))}
        </div>
      )}

      {/* 内容搜索命中降级提示（命中文件不可用时）—— 两端共用 */}
      {searchNotice && (
        <div
          data-testid="search-notice"
          style={{
            position: "fixed",
            bottom: 16,
            ...(isMobile ? { left: 16, right: 16 } : { right: 16 }),
            zIndex: 1000,
            background: "#e3f2fd", border: "1px solid #90caf9", borderRadius: 6,
            padding: "10px 14px", maxWidth: isMobile ? "calc(100vw - 32px)" : 400,
            boxShadow: "0 2px 12px rgba(0,0,0,0.15)",
            fontSize: 12, color: "#1565c0",
          }}
        >
          ℹ️ {searchNotice}
        </div>
      )}

      <SettingsPanel
        open={settingsOpen}
        llmTarget={settingsLlmTarget}
        onClose={() => setSettingsOpen(false)}
        onReturnToChat={async () => {
          await chatPanelRef.current?.refreshConfig?.(true);
          setSettingsOpen(false);
        }}
        onConfigChanged={() => chatPanelRef.current?.refreshConfig?.()}
        onPrivacyPolicyClick={() => { setPolicyModalType("privacy"); setPolicyModalOpen(true); }}
        onEulaClick={() => { setPolicyModalType("eula"); setPolicyModalOpen(true); }}
        pinned={sidebarPinned}
        onPinnedChange={setSidebarPinned}
      />
      <HistoryPanel open={historyOpen} onClose={() => setHistoryOpen(false)} onRevertComplete={() => refreshMap()} onOpenPreviewTab={handleOpenPreviewTab} gitAvailable={gitAvailable} pinned={sidebarPinned} onPinnedChange={setSidebarPinned} />
      <ProfilePanel open={profileOpen} onClose={() => setProfileOpen(false)} pinned={sidebarPinned} onPinnedChange={setSidebarPinned} />
      <LearningPlanPanel open={learningPlansOpen} onClose={() => setLearningPlansOpen(false)} pinned={sidebarPinned} onPinnedChange={setSidebarPinned} onNavigateToNode={handlePlanGotoNode} mapVersion={mapRefreshKey} />
      <SkillsPanel
        open={skillsOpen}
        onClose={() => setSkillsOpen(false)}
        pinned={sidebarPinned}
        onPinnedChange={setSidebarPinned}
        onCreateByChat={() => {
          // ① 关面板（移动端是全屏的，不关就看不到输入框）
          setSkillsOpen(false);
          // ② 移动端把视图切回 chat —— 否则用户停在 pages/map 上，预填了也看不见
          if (isMobile) setMobileView("chat");
          // ③ 只预填不发送：用户要先能改这句话（真正发送走 ChatPanelHandle.sendMessage）
          chatPanelRef.current?.prefillInput(t("settings.skills.createByChatPrompt"));
        }}
      />
      <ImportModal open={importModalOpen} onClose={() => setImportModalOpen(false)} onImportComplete={handleImportComplete} defaultParentId={selectedNodeId ?? "root"} />
      <ExportPreviewDialog
        open={exportPreview !== null}
        preview={exportPreview?.preview ?? null}
        exporting={exportingPreview}
        onCancel={closeExportPreview}
        onConfirm={() => { void confirmExportPreview(); }}
      />
      <TransferModal
        open={Boolean(transferNodeId) || Boolean(transferRequest)}
        nodeIds={transferRequest ? transferRequest.nodeIds : transferNodeId ? [transferNodeId] : []}
        sourceMapId={transferRequest?.sourceMapId ?? null}
        initialMode={transferRequest?.mode}
        initialTargetMapId={transferRequest ? getCurrentMapId() : undefined}
        onClose={() => {
          closeTransferRequest?.();
          closeTransferModal?.();
        }}
        onComplete={() => {
          if (transferRequest) handleTransferRequestComplete?.();
          else closeTransferModal?.();
        }}
      />
      <NodeSearch
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        getNodesForSearch={() => knowledgeMapRef.current?.getNodesForSearch() ?? {}}
        onSelectNode={handleSearchSelect}
        onOpenNote={handleSearchNoteOpen}
        onSearchContent={onSearchContent}
        onSelectContent={handleSearchContentSelect}
      />

      {/* Node guidance popover (both desktop and mobile) */}
      {guidancePopover && (
        <GuidancePopover
          nodeLabel={guidancePopover.nodeLabel}
          words={guidancePopover.words}
          anchorRect={guidancePopover.anchorRect}
          onWordClick={handleGuidanceWordClick}
          onClose={() => setGuidancePopover(null)}
        />
      )}

      {/* Privacy Policy / EULA modal (both desktop and mobile) */}
      <PrivacyPolicy
        open={policyModalOpen}
        onClose={() => setPolicyModalOpen(false)}
        type={policyModalType}
      />

      {/* 划选菜单（右键菜单 / 移动端气泡+底部弹层） */}
      <SelectionMenu
        isMobile={isMobile}
        chatPanelRef={chatPanelRef}
        setMobileView={setMobileView}
      />

      <TrashLauncher onRestored={() => refreshMap()} />
    </>
  );
}
