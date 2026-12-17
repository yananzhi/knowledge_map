import { useLayoutState } from "./useLayoutState.js";
import { DesktopLayout } from "./DesktopLayout.js";
import { MobileLayout } from "./MobileLayout.js";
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
 * Both branches receive the full LayoutState verbatim (`{...L}`) and render the
 * shared overlays ({@link SharedOverlays}) at the end of their tree.
 */
export function Layout({ onLogout }: LayoutProps) {
  const L = useLayoutState({ onLogout });
  if (L.isMobile) {
    return <MobileLayout {...L} />;
  }
  return <DesktopLayout {...L} />;
}
