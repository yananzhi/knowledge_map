/**
 * DeploymentModeContext — distinguishes "desktop" (Electron) vs "server" (HTTP) mode.
 *
 * Components use `useDeploymentMode()` to conditionally render UI:
 * - desktop: hide logout, show data dir selector, skip auth, etc.
 * - server:  normal browser flow
 *
 * The value is injected at app init time in index.tsx by checking
 * `window.electronAPI?.deploymentMode`.
 */

import React from "react";

export type DeploymentMode = "desktop" | "server";

export const DeploymentModeContext = React.createContext<DeploymentMode>("server");

export function useDeploymentMode(): DeploymentMode {
  return React.useContext(DeploymentModeContext);
}
