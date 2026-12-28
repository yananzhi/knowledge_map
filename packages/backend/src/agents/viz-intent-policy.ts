/** Generation and validation must agree, including callers omitting the default. */
export function requiresVizIntent(mode?: "off" | "auto" | "always"): boolean {
  return (mode ?? "auto") !== "off";
}
