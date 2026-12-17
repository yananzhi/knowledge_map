import i18n from "../../../i18n/index.js";

export async function copyNoteText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function copyStatus(success: boolean) {
  return i18n.t(success ? "noteEditor.copied" : "noteEditor.copyFailed");
}
