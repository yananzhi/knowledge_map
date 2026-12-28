import { useTranslation } from "react-i18next";
import { KnowledgeMap } from "../KnowledgeMap/KnowledgeMap.js";
import { ChatPanel } from "../ChatPanel/ChatPanel.js";
import { LeftSidebar } from "../LeftSidebar/LeftSidebar.js";
import { TabBar } from "../TabBar/TabBar.js";
import { MapSelector } from "../MapSelector/MapSelector.js";
import { PageViewer } from "../PageViewer/PageViewer.js";
import { NoteViewer } from "../NoteViewer/NoteViewer.js";
import { LinkBanner } from "../LinkBanner/LinkBanner.js";
import { WrongbookViewer } from "../WrongbookViewer/WrongbookViewer.js";
import { DependencyGraphEditor } from "../DependencyGraph/DependencyGraphEditor.js";
import { buildHistoryFileUrl } from "../../services/api/index.js";
import type { LayoutViewProps } from "./types.js";
import { USER_ID } from "./useLayoutState.js";
import { SharedOverlays } from "./SharedOverlays.js";
import { isNoteTab, useKeepAliveTabIds } from "./useKeepAliveTabIds.js";

/**
 * Desktop (PC browser / Electron) layout: three horizontal columns —
 * LeftSidebar | map + TabBar | ChatPanel — plus the shared overlays.
 *
 * DUAL-MODE WARNING: Desktop TabBar must NOT pass `vertical`.
 * `vertical=true` makes tabs display as 2-per-row CSS Grid (mobile layout).
 * Desktop needs single horizontal row of tabs (flex layout).
 * See Layout.mobile.test.tsx "TabBar vertical prop differs by device".
 *
 * This is a presentational component; all state and callbacks come from
 * useLayoutState via {@link LayoutViewProps}.
 */
export function DesktopLayout(props: LayoutViewProps) {
  const { t } = useTranslation();
  const {
    containerRef,
    setSettingsOpen,
    setHistoryOpen,
    setProfileOpen,
    setLearningPlansOpen,
    setSkillsOpen,
    editMode,
    handleEditModeToggle,
    setImportModalOpen,
    setSearchOpen,
    handleOpenHelp,
    handleOpenMovedTarget,
    handleOpenDebug,
    handleOpenInBrowser,
    handleManualRefresh,
    tabs,
    activeTabId,
    handleTabClick,
    handleReturnToMap,
    closeTab,
    closeAllTabs,
    closeRightTabs,
    closeLeftTabs,
    closeOtherTabs,
    knowledgeMapRef,
    mapRefreshKey,
    selectedNodeId,
    handleNodeSelect,
    handleLocateNode,
    handleCollapsedChange,
    handleActiveSessionChange,
    handleNodePageOpen,
    highlightNodeIds,
    setHighlightNodeIds,
    selectedNodeIds,
    setSelectedNodeIds,
    setConfirmDeleteOpen,
    handleExitEditMode,
    handleExportNode,
    handleExportFullMap,
    handleImportNode,
    openTransferModal,
    openCrossMapPaste,
    handleGuidanceIconClick,
    handleUndo,
    activeTab,
    handleRefreshPage,
    handleSubmitAnswers,
    dragging,
    panelRef,
    displayWidth,
    collapsed,
    setCollapsed,
    chatPanelRef,
    handleMapUpdate,
    setIsStreaming,
    openPageTab,
    openNoteTab,
    openDependencyGraph,
    setEditMode,
  } = props;
  void setEditMode; // editMode is read-only in desktop view; setter kept for parity.

  // 页面标签保活：切走只隐藏，iframe 不卸载，页内滚动位置等状态得以保留。
  const keepAliveTabIds = useKeepAliveTabIds(tabs, activeTabId);

  // Left dock: only when pinned does the drawer enter flex flow and push Center (TabBar moves).
  // When not pinned it floats over the content area below TabBar (top 32), so the Rail and TabBar
  // don't move or flash — just the drawer pops over. Exclusive: only one left panel at a time.
  const hasLeftDrawerOpen = props.settingsOpen || props.historyOpen || props.profileOpen || props.learningPlansOpen || props.skillsOpen;
  const isLeftDocked = !props.isMobile && props.sidebarPinned && hasLeftDrawerOpen;
  const dockedLeftWidth = isLeftDocked ? (props.learningPlansOpen ? 400 : 380) : 0;

  const openLeftPanel = (which: "settings" | "history" | "profile" | "learningPlans" | "skills") => {
    // Exclusive: activate the chosen panel, close the other three.
    // This makes the pinned left region behave as a single sidebar that switches content,
    // instead of stacking multiple fixed panels at the same left:48.
    props.setSettingsOpen(which === "settings");
    props.setHistoryOpen(which === "history");
    props.setProfileOpen(which === "profile");
    props.setLearningPlansOpen(which === "learningPlans");
    props.setSkillsOpen(which === "skills");
  };

  return (
    <div ref={containerRef} style={{ display: "flex", height: "100vh", width: "100vw", overflow: "hidden", position: "relative" }}>
      <LeftSidebar
        onSettingsClick={() => openLeftPanel("settings")}
        onHistoryClick={() => openLeftPanel("history")}
        onProfileClick={() => openLeftPanel("profile")}
        onLearningPlansClick={() => openLeftPanel("learningPlans")}
        onSkillsClick={() => openLeftPanel("skills")}
        onDependencyGraphClick={openDependencyGraph}
        editMode={editMode}
        onEditModeToggle={handleEditModeToggle}
        onImportClick={() => setImportModalOpen(true)}
        onSearchClick={() => setSearchOpen(true)}
        onHelpClick={() => handleOpenHelp()}
        onDebugClick={() => void handleOpenDebug()}
        onOpenInBrowser={() => void handleOpenInBrowser()}
        onRefreshClick={handleManualRefresh}
      />
      {/* Docked left drawer placeholder — pushes Center via flex, panel itself is fixed at left:48 overlaying this slot */}
      {isLeftDocked && (
        <div
          data-testid="left-docked-placeholder"
          style={{ width: dockedLeftWidth, flexShrink: 0, transition: "width 0.25s ease" }}
          aria-hidden
        />
      )}

      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
        <TabBar
          tabs={tabs}
          activeTabId={activeTabId}
          onTabClick={handleTabClick}
          onTabClose={closeTab}
          onCloseAll={closeAllTabs}
          onCloseRight={closeRightTabs}
          onCloseLeft={closeLeftTabs}
          onCloseOther={closeOtherTabs}
          onReturnToMap={handleReturnToMap}
          rightSlot={
            <>
              <MapSelector />
              <button
                onClick={() => setCollapsed(!collapsed)}
              aria-label={collapsed ? t("sidebar.expandChat") : t("sidebar.collapseChat")}
              title={collapsed ? t("sidebar.expandChat") : t("sidebar.collapseChat")}
              data-testid="layout-chat-toggle"
              style={{
                width: 36,
                height: 22,
                borderRadius: 4,
                border: collapsed ? "1px solid #ccc" : "1px solid #4a90d9",
                background: collapsed ? "#fff" : "#e3f2fd",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: 0,
                flexShrink: 0,
              }}
            >
              {/* VS Code-like layout icon: outer rect + vertical divider, right pane filled when expanded */}
              <svg width="20" height="14" viewBox="0 0 20 14" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden>
                <rect x="0.5" y="0.5" width="19" height="13" rx="1.5" stroke={collapsed ? "#999" : "#4a90d9"} strokeWidth="1" />
                <line x1="12" y1="1" x2="12" y2="13" stroke={collapsed ? "#bbb" : "#4a90d9"} strokeWidth="1" />
                <rect x="12.8" y="1.6" width="5.7" height="10.8" rx="0.5" fill={collapsed ? "transparent" : "#4a90d9"} opacity={collapsed ? 0 : 0.18} />
              </svg>
            </button>
            </>
          }
        />
        <div style={{ flex: 1, minWidth: 0, minHeight: 0, position: "relative" }}>
          <div style={{ position: "absolute", inset: 0, display: activeTabId === "map" || !activeTab ? undefined : "none" }}>
            <KnowledgeMap
              ref={knowledgeMapRef}
              mapVersion={mapRefreshKey}
              selectedNodeId={selectedNodeId}
              onSelectedNodeChange={props.handleSelectedNodeChange}
              onNodeSelect={handleNodeSelect}
              onCollapsedChange={handleCollapsedChange}
              onNodePageOpen={handleNodePageOpen}
              highlightNodeIds={highlightNodeIds}
              onHighlightConsumed={() => setHighlightNodeIds([])}
              editMode={editMode}
              selectedNodeIds={selectedNodeIds}
              onSelectedNodesChange={setSelectedNodeIds}
              onConfirmDelete={() => setConfirmDeleteOpen(true)}
              onExitEditMode={handleExitEditMode}
              onExportNode={handleExportNode}
              onExportFullMap={handleExportFullMap}
              onImportNode={handleImportNode}
              onTransferToMap={openTransferModal}
              onCrossMapPaste={openCrossMapPaste}
              onGuidanceIconClick={handleGuidanceIconClick}
              onUndo={editMode ? handleUndo : undefined}
              onBackgroundRefresh={handleManualRefresh}
            />
          </div>
          {tabs.map((tab) => {
            if (!keepAliveTabIds.has(tab.id)) return null;
            const isActive = tab.id === activeTabId;
            if (isNoteTab(tab)) {
              return (
                <div
                  key={`${tab.id}:${tab.noteReloadKey ?? 0}`}
                  data-note-tab={tab.id}
                  style={{
                    position: "absolute",
                    inset: 0,
                    visibility: isActive ? "visible" : "hidden",
                    pointerEvents: isActive ? undefined : "none",
                  }}
                >
                  <NoteViewer
                    scope={tab.noteScope!}
                    nodeId={tab.noteNodeId!}
                    noteUid={tab.noteUid!}
                    tabId={tab.id}
                    initialReadOnly={tab.noteReadOnly}
                    requireDraftConfirmation={tab.noteDraftRequireConfirm === true}
                    active={isActive}
                    onNavigateBack={() => closeTab(tab.id)}
                  />
                </div>
              );
            }
            // 页面标签保活：访问过的页面即使不是 active 也留在 DOM 里，只隐藏。
            if (!tab.url || tab.type === "wrongbook") return null;
            return (
              <div
                key={tab.id}
                data-page-tab={tab.id}
                style={{
                  position: "absolute",
                  inset: 0,
                  display: "flex",
                  flexDirection: "column",
                  // 不能用 display:none：真实 Chromium 在祖先 display:none 时会重置
                  // iframe 的滚动位置。visibility:hidden 保留布局盒，滚动位置不丢。
                  visibility: isActive ? "visible" : "hidden",
                  pointerEvents: isActive ? undefined : "none",
                }}
              >
                {tab.linkInfo && (
                  <LinkBanner
                    linkInfo={tab.linkInfo}
                    onJump={(targetId) => handleNodeSelect(targetId)}
                  />
                )}
                <div style={{ flex: 1, minHeight: 0, position: "relative" }}>
                  <PageViewer
                    key={`${tab.id}-${tab.pageReloadKey ?? 0}`}
                    url={tab.url}
                    needsRefresh={tab.needsRefresh}
                    onRefresh={() => handleRefreshPage(tab.id)}
                    onNavigateBack={() => closeTab(tab.id)}
                    onSubmitAnswers={handleSubmitAnswers}
                    onOpenHelpPage={handleOpenHelp}
                    onOpenMovedTarget={handleOpenMovedTarget}
                  />
                </div>
                {isActive && dragging && (
                  <div
                    style={{
                      position: "absolute",
                      inset: 0,
                      zIndex: 9999,
                      cursor: "col-resize",
                    }}
                  />
                )}
              </div>
            );
          })}
          {activeTab?.type === "dependency-graph" && (
            <div style={{ position: "absolute", inset: 0 }}>
              <DependencyGraphEditor />
            </div>
          )}
          {activeTab?.type === "wrongbook" && activeTab.wrongbookNodeId && (
            <div style={{ position: "absolute", inset: 0 }}>
              <WrongbookViewer
                nodeId={activeTab.wrongbookNodeId}
                onNavigateBack={() => closeTab(activeTabId)}
              />
            </div>
          )}
          {activeTab?.type === "preview" && activeTab.previewData && (
            <div style={{ position: "absolute", inset: 0 }}>
              <KnowledgeMap
                key={activeTab.id}
                userId={`preview-${activeTab.id}`}
                apiGetMapFn={() => Promise.resolve(activeTab.previewData!)}
                mapVersion={0}
                readOnly={true}
                previewCommitHash={activeTab.previewCommitHash}
                onNodePageOpen={(nodeId, htmlFile, label) => {
                  if (htmlFile && activeTab.previewCommitHash) {
                    const filePath = `nodes/${nodeId}/${htmlFile}`;
                    openPageTab(
                      buildHistoryFileUrl(USER_ID, activeTab.previewCommitHash, filePath),
                      label
                    );
                  }
                }}
                onExitPreview={() => closeTab(activeTabId)}
                onRevertToVersion={() => {
                  const hash = activeTab.previewCommitHash;
                  if (!hash) return;
                  const prefix = t("layout.previewPrefix");
                  const cleanTitle = activeTab.title.startsWith(prefix) ? activeTab.title.slice(prefix.length) : activeTab.title;
                  props.setPreviewRevertTarget({ hash, title: cleanTitle });
                }}
                previewLabel={(() => {
                  const prefix = t("layout.previewPrefix");
                  return activeTab.title.startsWith(prefix) ? activeTab.title.slice(prefix.length) : activeTab.title;
                })()}
              />
            </div>
          )}
        </div>
      </div>

      {/* Drag handle */}
      {!collapsed && (
        <div
          onMouseDown={props.handleMouseDown}
          style={{
            width: dragging ? 3 : 1,
            cursor: "col-resize",
            backgroundColor: dragging ? "#4a90d9" : "transparent",
            transition: dragging ? "none" : "background-color 0.2s",
            zIndex: 10,
            flexShrink: 0,
            padding: "0 5px",
            boxSizing: "content-box",
          }}
        />
      )}

      <div
        ref={panelRef}
        style={{
          width: displayWidth,
          flexShrink: 0,
          display: "flex",
          flexDirection: "column",
          borderLeft: "1px solid #e0e0e0",
          transition: dragging ? "none" : "width 0.2s ease",
          height: "100%",
        }}
      >
        {/* Collapse toggle — always rendered, hidden when expanded */}
        <button
          onClick={() => setCollapsed(false)}
          aria-label={t("sidebar.expandChat")}
          style={{
            padding: "8px 0",
            cursor: "pointer",
            textAlign: "center",
            fontSize: 18,
            userSelect: "none",
            color: "#999",
            display: collapsed ? undefined : "none",
            border: "none",
            background: "transparent",
            width: "100%",
          }}
        >
          ‹
        </button>
        {/* ChatPanel — always mounted, hidden via CSS when collapsed */}
        <div style={{
          ...(collapsed
            ? { display: "none" }
            : { display: "flex", flex: 1, minHeight: 0, flexDirection: "column" }),
        }}>
          <ChatPanel
            ref={chatPanelRef}
            onMapUpdate={handleMapUpdate}
            onStreamingChange={setIsStreaming}
            onActiveSessionChange={handleActiveSessionChange}
            selectedNodeId={selectedNodeId}
            selectedNodeLabel={props.selectedNodeLabel}
            onClearSelectedNode={() => handleNodeSelect(null)}
            activeTab={activeTab ?? null}
            tabs={tabs}
            activeTabId={activeTabId}
            onOpenPage={openPageTab}
            onOpenNote={openNoteTab}
            onLocateNode={handleLocateNode}
            onOpenSettings={() => setSettingsOpen(true)}
            onManageModels={props.openModelSettings}
            onOpenHelpPage={(pageId) => handleOpenHelp(pageId)}
          />
        </div>
      </div>

      <SharedOverlays {...props} />
    </div>
  );
}
