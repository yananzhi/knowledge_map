import { KnowledgeMap } from "../KnowledgeMap/KnowledgeMap.js";
import { ChatPanel } from "../ChatPanel/ChatPanel.js";
import { PageViewer } from "../PageViewer/PageViewer.js";
import { NoteViewer } from "../NoteViewer/NoteViewer.js";
import { LinkBanner } from "../LinkBanner/LinkBanner.js";
import { WrongbookViewer } from "../WrongbookViewer/WrongbookViewer.js";
import { MobileBottomNav, MoreActionSheet } from "../MobileBottomNav/MobileBottomNav.js";
import { MobileHeader } from "../MobileHeader/MobileHeader.js";
import { TabBar } from "../TabBar/TabBar.js";
import { MapSelector } from "../MapSelector/MapSelector.js";
import type { LayoutViewProps } from "./types.js";
import { USER_ID } from "./useLayoutState.js";
import { SharedOverlays } from "./SharedOverlays.js";
import { isNoteTab, useKeepAliveTabIds } from "./useKeepAliveTabIds.js";

/**
 * Mobile (phone browser) layout: vertical stack — MobileHeader | content area
 * that switches between map / chat / pages views | MobileBottomNav — plus the
 * MoreActionSheet and shared overlays.
 *
 * DUAL-MODE WARNING: Mobile TabBar passes `vertical` for 2-per-row grid.
 * Desktop TabBar must NOT pass `vertical`.
 * See Layout.mobile.test.tsx "TabBar vertical prop differs by device".
 *
 * NOTE: handleMobileViewChange, handleMobilePageClick, handleMobilePageBack,
 * and handleMobileBack are declared in useLayoutState (before the desktop
 * early return) to satisfy React's Rules of Hooks.
 *
 * This is a presentational component; all state and callbacks come from
 * useLayoutState via {@link LayoutViewProps}.
 */
export function MobileLayout(props: LayoutViewProps) {
  const {
    mobileView,
    mobileActivePage,
    activeTab,
    handleMobilePageBack,
    handleMobileBack,
    refreshMap,
    setSearchOpen,
    knowledgeMapRef,
    mapRefreshKey,
    selectedNodeId,
    handleNodeSelect,
    handleLocateNode,
    handleCollapsedChange,
    handleActiveSessionChange,
    handleNodePageOpen,
    setMobileView,
    setMobileSelectedPageId,
    tabs,
    handleReturnToMap,
    highlightNodeIds,
    setHighlightNodeIds,
    editMode,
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
    handleManualRefresh,
    chatPanelRef,
    handleMapUpdate,
    setIsStreaming,
    openPageTab,
    openNoteTab,
    setSettingsOpen,
    handleOpenHelp,
    handleOpenMovedTarget,
    handleOpenDebug,
    handleMobileViewChange,
    moreSheetOpen,
    setMoreSheetOpen,
    setImportModalOpen,
    handleEditModeToggle,
    setHistoryOpen,
    setProfileOpen,
    setLearningPlansOpen,
    setSkillsOpen,
    onLogout,
    handleMobilePageClick,
    mobileSelectedPageId,
    closeTab,
    closeAllTabs,
    closeRightTabs,
    closeLeftTabs,
    closeOtherTabs,
    handleRefreshPage,
    handleSubmitAnswers,
    openDependencyGraph,
  } = props;

  // 页面标签保活：切走只隐藏，iframe 不卸载，页内滚动位置等状态得以保留。
  const keepAliveTabIds = useKeepAliveTabIds(tabs, mobileSelectedPageId ?? "map");

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100dvh", width: "100vw", overflow: "hidden" }}>
      {/* Mobile Header */}
      <MobileHeader
        activeView={mobileView}
        mapSelector={<MapSelector compact />}
        pageTitle={mobileActivePage?.title}
        onSessionPickerOpen={() => {
          // Trigger session list toggle via a ref or callback — for now
          // we rely on ChatPanel's internal session list state
        }}
        onNewSession={() => {
          // Trigger new session via ChatPanel — we'll add a ref later
        }}
        onPageBack={handleMobilePageBack}
        onBack={handleMobileBack}
        onResetFocus={refreshMap}
        onSearchClick={() => setSearchOpen(true)}
      />

      {/* Main Content Area — switches based on mobileView */}
      <div style={{ flex: 1, minHeight: 0, position: "relative", overflow: "hidden" }}>
        {/* Map view */}
        <div style={{
          position: "absolute", inset: 0,
          display: mobileView === "map" ? undefined : "none",
        }}>
          <KnowledgeMap
            ref={knowledgeMapRef}
            mapVersion={mapRefreshKey}
            selectedNodeId={selectedNodeId}
            onSelectedNodeChange={props.handleSelectedNodeChange}
            onNodeSelect={handleNodeSelect}
            onCollapsedChange={handleCollapsedChange}
            onNodePageOpen={(nodeId, htmlFile, label, nodeType, linkInfo) => {
              const tabId = handleNodePageOpen(nodeId, htmlFile, label, nodeType, linkInfo);
              // Auto-switch to pages view when a page is opened
              setMobileView("pages");
              if (nodeType === "page:wrongbook") {
                // Find the wrongbook tab that was just opened
                const newTab = tabs.find((t) => t.wrongbookNodeId === nodeId);
                if (newTab) setMobileSelectedPageId(newTab.id);
              } else if (tabId) {
                setMobileSelectedPageId(tabId);
              }
            }}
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

        {/* Chat view */}
        <div style={{
          position: "absolute", inset: 0,
          display: mobileView === "chat" ? undefined : "none",
          flexDirection: "column",
        }}>
          <ChatPanel
            ref={chatPanelRef}
            onMapUpdate={handleMapUpdate}
            onStreamingChange={setIsStreaming}
            onActiveSessionChange={handleActiveSessionChange}
            selectedNodeId={selectedNodeId}
            selectedNodeLabel={props.selectedNodeLabel}
            onClearSelectedNode={() => handleNodeSelect(null)}
            activeTab={mobileActivePage ?? activeTab ?? null}
            tabs={tabs}
            activeTabId={(mobileActivePage ?? activeTab)?.id ?? "map"}
            onOpenPage={(url, title) => {
              handleMobilePageClick(openPageTab(url, title));
              setMobileView("pages");
            }}
            onOpenNote={openNoteTab}
            onLocateNode={handleLocateNode}
            onOpenSettings={() => setSettingsOpen(true)}
            onManageModels={props.openModelSettings}
            onOpenHelpPage={(pageId) => handleOpenHelp(pageId)}
          />
        </div>

        {/* Pages view — 不能用 display:none 切走：会让保活 iframe 丢滚动位置 */}
        <div style={{
          position: "absolute", inset: 0,
          display: "flex",
          flexDirection: "column",
          visibility: mobileView === "pages" ? "visible" : "hidden",
          pointerEvents: mobileView === "pages" ? undefined : "none",
        }}>
          {/* 错题本等无 URL 的内置页；笔记、依赖树走下方保活遍历 */}
          {mobileActivePage && !mobileActivePage.url && mobileActivePage.type !== "note" && mobileActivePage.type !== "dependency-graph" && (
            mobileActivePage.type === "wrongbook" && mobileActivePage.wrongbookNodeId ? (
              <WrongbookViewer
                nodeId={mobileActivePage.wrongbookNodeId}
                onNavigateBack={handleMobilePageBack}
              />
            ) : (
              <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
                {mobileActivePage.linkInfo && (
                  <LinkBanner
                    linkInfo={mobileActivePage.linkInfo}
                    onJump={(targetId) => handleNodeSelect(targetId)}
                  />
                )}
                <div style={{ flex: 1, minHeight: 0, position: "relative" }}>
                  <PageViewer
                    key={`${mobileActivePage.id}-${mobileActivePage.pageReloadKey ?? 0}`}
                    url={mobileActivePage.url!}
                    needsRefresh={mobileActivePage.needsRefresh}
                    onRefresh={() => handleRefreshPage(mobileActivePage!.id)}
                    onNavigateBack={handleMobilePageBack}
                    onSubmitAnswers={handleSubmitAnswers}
                    onOpenHelpPage={handleOpenHelp}
                    onOpenMovedTarget={handleOpenMovedTarget}
                  />
                </div>
              </div>
            )
          )}

          {/* 页面/笔记标签保活：切走只隐藏，iframe/滚动位置与编辑器实例不丢 */}
          {tabs.map((tab) => {
            if (!keepAliveTabIds.has(tab.id)) return null;
            if (tab.type === "dependency-graph") {
              const isActive = mobileView === "pages" && mobileActivePage?.id === tab.id;
              return (
                <div key={tab.id} ref={props.graphSlotRef} hidden={!isActive} style={{ position: "absolute", inset: 0 }} />
              );
            }
            if (isNoteTab(tab)) {
              const isActive = mobileView === "pages" && mobileActivePage?.id === tab.id;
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
                    onNavigateBack={handleMobilePageBack}
                  />
                </div>
              );
            }
            if (!tab.url) return null;
            const isActive = mobileActivePage?.id === tab.id;
            return (
              <div
                key={tab.id}
                data-page-tab={tab.id}
                style={{
                  position: "absolute",
                  inset: 0,
                  display: "flex",
                  flexDirection: "column",
                  // 同 DesktopLayout：display:none 会让 Chromium 重置 iframe 滚动位置，
                  // 用 visibility:hidden 隐藏并保留布局盒。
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
              </div>
            );
          })}

          {!mobileActivePage && (
            // Tab grid — 2 per row, auto wrap
            <TabBar
              tabs={tabs}
              activeTabId={mobileSelectedPageId || "map"}
              onTabClick={handleMobilePageClick}
              onTabClose={closeTab}
              onCloseAll={closeAllTabs}
              onCloseRight={closeRightTabs}
              onCloseLeft={closeLeftTabs}
              onCloseOther={closeOtherTabs}
              onReturnToMap={handleReturnToMap}
              vertical
            />
          )}
        </div>
      </div>

      {/* Bottom Navigation */}
      <MobileBottomNav
        activeView={mobileView}
        onViewChange={handleMobileViewChange}
        editMode={editMode}
      />

      {/* More Action Sheet */}
      <MoreActionSheet
        open={moreSheetOpen}
        onClose={() => setMoreSheetOpen(false)}
        onImportClick={() => setImportModalOpen(true)}
        onEditModeToggle={handleEditModeToggle}
        onHistoryClick={() => setHistoryOpen(true)}
        onSettingsClick={() => setSettingsOpen(true)}
        onProfileClick={() => setProfileOpen(true)}
        profileDirty={props.profileDirty}
        onLearningPlansClick={() => setLearningPlansOpen(true)}
        onSkillsClick={() => setSkillsOpen(true)}
        onDependencyGraphClick={() => { setMoreSheetOpen(false); openDependencyGraph(); }}
        onLogout={onLogout}
        onHelpClick={() => handleOpenHelp()}
        onDebugClick={() => void handleOpenDebug()}
        onRefreshClick={handleManualRefresh}
        editMode={editMode}
      />

      <SharedOverlays {...props} />
    </div>
  );
}
