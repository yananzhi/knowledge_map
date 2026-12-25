/**
 * Token 数量输入的解析与紧凑格式化（支持 128K / 1.5M 这类简写）。
 *
 * - parseTokenCount: "" → undefined（清空）；合法 → 正整数；非法 → null。
 * - formatTokenCount: 1000000 → "1M"、384000 → "384K"、131072 → "131072"。
 */

const SUFFIX_MULTIPLIER: Record<string, number> = {
  k: 1_000,
  m: 1_000_000,
  b: 1_000_000_000,
};

export function parseTokenCount(input: string): number | undefined | null {
  const normalized = input.replace(/[\s,_]/g, "");
  if (normalized === "") return undefined;
  const match = /^(?:\d+(?:\.\d+)?|\.\d+)([kmb])?$/i.exec(normalized);
  if (!match) return null;
  const suffix = match[1]?.toLowerCase();
  const multiplier = suffix ? SUFFIX_MULTIPLIER[suffix] : 1;
  const numberPart = suffix ? normalized.slice(0, -1) : normalized;
  const raw = Number(numberPart) * multiplier;
  const rounded = Math.round(raw);
  if (!Number.isSafeInteger(rounded) || rounded < 1) return null;
  if (Math.abs(raw - rounded) > Math.max(1e-6, raw * 1e-12)) return null;
  return rounded;
}

function formatAtUnit(value: number, unit: number): string | null {
  const scaled = Math.round((value / unit) * 100) / 100;
  if (scaled < 1 || Math.abs(scaled * unit - value) > 1e-6) return null;
  return String(scaled);
}

export function formatTokenCount(value: number | undefined): string {
  if (value === undefined) return "";
  const units: Array<[number, string]> = [[1_000_000_000, "B"], [1_000_000, "M"], [1_000, "K"]];
  for (const [unit, suffix] of units) {
    const scaled = formatAtUnit(value, unit);
    if (scaled !== null) return `${scaled}${suffix}`;
  }
  return String(value);
}

/** 输入过程中允许出现的草稿形态（含未完成的 "1." / "K"），非法字符直接拒绝。 */
export function isTokenCountDraft(input: string): boolean {
  return /^[\d\s,_.]*[kmbKMB]?$/.test(input);
}
