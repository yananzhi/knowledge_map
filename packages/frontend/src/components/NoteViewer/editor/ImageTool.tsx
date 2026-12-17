import { ChatImageMediaTypeSchema } from "@knowledge-world/shared";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { collectClipboardImageFiles } from "./note-clipboard-images.js";

export function ImageTool({ onFiles }: { readonly onFiles: (files: readonly File[]) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const { t } = useTranslation();
  return <>
    <button type="button" onMouseDown={(event) => event.preventDefault()}
      onClick={() => ref.current?.click()}>{t("noteEditor.image")}</button>
    <input type="file" hidden multiple ref={ref} accept={ChatImageMediaTypeSchema.options.join(",")}
      aria-label={t("noteEditor.chooseImages")} onChange={(event) => {
        const files = collectClipboardImageFiles({ files: event.currentTarget.files ?? [] });
        event.currentTarget.value = "";
        if (files.length) onFiles(files);
      }} />
  </>;
}
