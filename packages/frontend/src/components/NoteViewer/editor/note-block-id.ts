/** Generates a unique BlockNote block id, with a fallback for environments without `crypto.randomUUID`. */
export function createBlockId(): string {
  const cryptoApi: { randomUUID?: () => string } | undefined = typeof globalThis.crypto !== "undefined"
    ? globalThis.crypto as { randomUUID?: () => string }
    : undefined;
  if (typeof cryptoApi?.randomUUID === "function") return cryptoApi.randomUUID();
  return `markdown-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}