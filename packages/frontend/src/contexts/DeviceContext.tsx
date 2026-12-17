/**
 * DeviceContext — distinguishes "mobile" vs "desktop" viewport.
 *
 * Components use `useIsMobile()` to conditionally render mobile or desktop UI.
 * The value is set at app init time by checking `matchMedia` + UA string,
 * and updates dynamically on orientation/resizing via matchMedia listener.
 *
 * This is separate from DeploymentModeContext (desktop/server) which
 * distinguishes Electron vs HTTP deployment, not device type.
 */

import React, { useState, useEffect, useContext } from "react";

export type DeviceType = "mobile" | "desktop";

export const DeviceContext = React.createContext<DeviceType>("desktop");

/** Convenience hook — returns true on mobile viewports */
export function useIsMobile(): boolean {
  return useContext(DeviceContext) === "mobile";
}

/** Raw device type hook — returns the full DeviceType value */
export function useDevice(): DeviceType {
  return useContext(DeviceContext);
}

/** Detection logic — used at init and by the provider */
export function detectDevice(): DeviceType {
  const mql = window.matchMedia("(max-width: 767px)");
  const uaMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  return mql.matches || uaMobile ? "mobile" : "desktop";
}

/** Provider component — wraps the app and updates on viewport changes */
export function DeviceProvider({ children }: { children: React.ReactNode }) {
  const [device, setDevice] = useState<DeviceType>(detectDevice);

  useEffect(() => {
    const mql = window.matchMedia("(max-width: 767px)");
    const handler = (e: MediaQueryListEvent) => {
      // matchMedia only fires when the result changes (crosses 768px),
      // so this is efficient — no debouncing needed.
      const uaMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
      setDevice(e.matches || uaMobile ? "mobile" : "desktop");
    };
    mql.addEventListener("change", handler);
    return () => mql.removeEventListener("change", handler);
  }, []);

  return (
    <DeviceContext.Provider value={device}>
      {children}
    </DeviceContext.Provider>
  );
}
