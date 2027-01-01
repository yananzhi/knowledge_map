import { useCallback, useState } from "react";
import { createPortal } from "react-dom";
import { useLayoutState } from "./useLayoutState.js";
import { DesktopLayout } from "./DesktopLayout.js";
import { MobileLayout } from "./MobileLayout.js";
import { SettingsPanel } from "../SettingsPanel/SettingsPanel.js";
import { ProfilePanel } from "../ProfilePanel/ProfilePanel.js";
import { DependencyGraphEditor } from "../DependencyGraph/DependencyGraphEditor.js";
import type { LayoutProps, LayoutViewProps } from "./types.js";

/** 两套布局只有挂载位置不同。首次打开依赖树后，跨断点移动同一 DOM 容器，
 * 让 React 保留编辑器、撤销栈及在途保存；真正关掉标签时才卸载。 */
export function LayoutWorkspace(props: LayoutViewProps) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const attachGraph = useCallback((slot: HTMLDivElement | null) => {
    if (!slot) return;
    const target = host ?? document.createElement("div");
    if (!host) {
      target.style.height = "100%";
      setHost(target);
    }
    slot.appendChild(target);
    return () => target.remove();
  }, [host]);
  const active = props.isMobile
    ? props.mobileView === "pages" && props.mobileActivePage?.type === "dependency-graph"
    : props.activeTab?.type === "dependency-graph";
  const View = props.isMobile ? MobileLayout : DesktopLayout;
  return <>
    <View {...props} graphSlotRef={attachGraph} />
    {host && props.tabs.some(tab => tab.type === "dependency-graph") && createPortal(
      <DependencyGraphEditor ref={props.dependencyGraphRef} active={active} />, host,
    )}
  </>;
}

/**
 * Top-level layout dispatcher.
 *
 * All shared state, refs, effects and callbacks live in {@link useLayoutState}
 * (so React's Rules of Hooks are satisfied unconditionally regardless of which
 * branch renders). This component only decides which presentational branch to
 * render based on the device form factor:
 *
 * - desktop (PC browser / Electron): {@link DesktopLayout}
 * - mobile (phone browser): {@link MobileLayout}
 *
 * Keep forms mounted across breakpoint changes so a resize does not discard edits.
 */
export function Layout({ onLogout }: LayoutProps) {
  const L = useLayoutState({ onLogout });
  return <>
    <LayoutWorkspace {...L} />
    <ProfilePanel
      open={L.profileOpen}
      onClose={() => L.setProfileOpen(false)}
      onDirtyChange={L.setProfileDirty}
      pinned={L.sidebarPinned}
      onPinnedChange={L.setSidebarPinned}
    />
    <SettingsPanel
      open={L.settingsOpen}
      llmTarget={L.settingsLlmTarget}
      onClose={() => L.setSettingsOpen(false)}
      onReturnToChat={async () => {
        await L.chatPanelRef.current?.refreshConfig?.(true);
        L.setSettingsOpen(false);
      }}
      onConfigChanged={() => L.chatPanelRef.current?.refreshConfig?.()}
      onPrivacyPolicyClick={() => { L.setPolicyModalType("privacy"); L.setPolicyModalOpen(true); }}
      onEulaClick={() => { L.setPolicyModalType("eula"); L.setPolicyModalOpen(true); }}
      pinned={L.sidebarPinned}
      onPinnedChange={L.setSidebarPinned}
    />
  </>;
}
