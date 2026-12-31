import { useLayoutState } from "./useLayoutState.js";
import { DesktopLayout } from "./DesktopLayout.js";
import { MobileLayout } from "./MobileLayout.js";
import { SettingsPanel } from "../SettingsPanel/SettingsPanel.js";
import type { LayoutProps } from "./types.js";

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
 * Keep SettingsPanel mounted across breakpoint changes so a resize does not
 * discard connection credentials or pending model selections.
 */
export function Layout({ onLogout }: LayoutProps) {
  const L = useLayoutState({ onLogout });
  return <>
    {L.isMobile ? <MobileLayout {...L} /> : <DesktopLayout {...L} />}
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
