import i18n from "../i18n/index.js";

export type Platform = "windows" | "mac" | "linux" | "unknown";

/** Detect the user's OS platform from browser APIs.
 *  In Electron, navigator.platform is reliable (e.g., "Win32", "MacIntel").
 *  In browser, navigator.userAgent is used as fallback. */
export function detectPlatform(): Platform {
  const platform = navigator.platform || "";
  const ua = navigator.userAgent || "";

  if (platform.startsWith("Win") || ua.includes("Windows")) return "windows";
  if (platform.startsWith("Mac") || ua.includes("Mac OS")) return "mac";
  if (platform.startsWith("Linux") || ua.includes("Linux")) return "linux";
  return "unknown";
}

/** Get the Git download URL for the detected platform. */
export function getGitDownloadUrl(platform: Platform): string {
  switch (platform) {
    case "windows": return "https://git-scm.com/download/win";
    case "mac": return "https://git-scm.com/download/mac";
    case "linux": return "https://git-scm.com/download/linux";
    default: return "https://git-scm.com/downloads";
  }
}

/** Get platform-specific installation instructions (localized). */
export function getGitInstallInstructions(platform: Platform): string {
  switch (platform) {
    case "windows":
      return i18n.t("gitInstall.windows");
    case "mac":
      return i18n.t("gitInstall.mac");
    case "linux":
      return i18n.t("gitInstall.linux");
    default:
      return i18n.t("gitInstall.unknown");
  }
}
