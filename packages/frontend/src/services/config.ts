// In desktop mode, window.electronAPI is injected by the Electron preload script.
// We check it directly instead of using the useDeploymentMode() hook,
// because this function is not a React component.
const w = window as unknown as { electronAPI?: { deploymentMode?: string } };

export function isDesktopMode(): boolean {
  return w.electronAPI?.deploymentMode === "desktop";
}

export function getUserId(): string {
  // Desktop mode: always single user "default"
  if (isDesktopMode()) {
    return "default";
  }
  // Server mode: derive from URL param
  const params = new URLSearchParams(window.location.search);
  return params.get("user") ?? "default";
}
