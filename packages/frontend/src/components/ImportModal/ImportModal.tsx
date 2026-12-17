import { useState, useRef, useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { apiPreviewImport, apiImportSubtree, apiGetMap } from "../../services/api/index.js";
import type { PlanForkResult, PlanImportPreview, KnowledgeNode } from "@knowledge-world/shared";
import { getUserId } from "../../services/config.js";
import { useIsMobile } from "../../contexts/DeviceContext.js";

const USER_ID = getUserId();

interface ParentOption {
  id: string;
  label: string;
  depth: number;
}

interface ImportModalProps {
  open: boolean;
  onClose: () => void;
  onImportComplete: (result: PlanForkResult) => void;
  /** Default parent node to import into (e.g. currently selected node). Defaults to "root". */
  defaultParentId?: string;
}

type Step = "select-file" | "preview" | "importing";

export function ImportModal({ open, onClose, onImportComplete, defaultParentId = "root" }: ImportModalProps) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const [step, setStep] = useState<Step>("select-file");
  const [zipBlob, setZipBlob] = useState<Blob | null>(null);
  const [preview, setPreview] = useState<PlanImportPreview | null>(null);
  const [parentOptions, setParentOptions] = useState<ParentOption[]>([]);
  const [selectedParentId, setSelectedParentId] = useState<string>(defaultParentId);
  const [idPrefix, setIdPrefix] = useState("");
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** 在途预览/建树的代际号：关闭弹窗或再次选文件时 +1，旧请求返回后据此放弃写状态。 */
  const requestSeqRef = useRef(0);
  /** 当前预览对应的 (parent, idPrefix)。初始预览不带父节点，服务端按 root 绑定。 */
  const previewParamsRef = useRef<{ parentId: string; idPrefix: string } | null>(null);

  /**
   * 包类型分支（设计 §4.3）。服务端只在计划包里带 `kind`，子树包响应沿用老契约不带
   * ⇒ 缺省按 `subtree` 处理（零回归）。
   * - `plan`：计划不挂树 ⇒ 隐藏父下拉与 id 前缀
   * - `plan-with-pages`：要建容器 ⇒ 保留父下拉（label 换成"容器放到："）与 id 前缀
   */
  const kind = preview?.kind ?? "subtree";
  const isPlanPackage = kind === "plan" || kind === "plan-with-pages";
  const isPlanOnly = kind === "plan";

  // Sync selectedParentId when the modal opens with a new defaultParentId
  // 只在打开时采纳默认父节点；打开期间用户在弹窗里做的选择不能被后台选中态变化覆盖。
  useEffect(() => {
    if (open) {
      setSelectedParentId(defaultParentId);
    }
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // 父组件直接置 open=false（绕过内部 handleClose）时同样复位：否则重开残留旧预览，
  // 旧 zip 可被误导入。只清状态不调 onClose（避免关→开循环）。
  useEffect(() => {
    if (!open) {
      requestSeqRef.current += 1;
      setStep("select-file");
      setZipBlob(null);
      setPreview(null);
      setParentOptions([]);
      setIdPrefix("");
      setError(null);
      previewParamsRef.current = null;
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }, [open]);

  // 前缀/父节点变化后预览即过期：防抖重跑带参预览，用于更新 conflicts/proposed_id_map。
  // 不阻塞导入——导入时会按当前参数重新取绑定，所以这里的请求迟到/失败都不会挡住确认。
  // 纯计划包无前缀/父输入，直接跳过。
  useEffect(() => {
    if (!open || step !== "preview" || !zipBlob || isPlanOnly) {
      return;
    }
    const previewParams = previewParamsRef.current;
    if (previewParams?.parentId === selectedParentId && previewParams.idPrefix === idPrefix) {
      return;
    }
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    const timer = setTimeout(async () => {
      try {
        const next = await apiPreviewImport(USER_ID, zipBlob, {
          id_prefix: idPrefix || undefined,
          parent_id: selectedParentId,
        });
        if (seq !== requestSeqRef.current) return;
        setPreview(next);
        previewParamsRef.current = { parentId: selectedParentId, idPrefix };
        setError(null);
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        const message = err instanceof Error ? err.message : t("import.parseFailed");
        setError(/missing manifest\.json/i.test(message) ? t("import.localCopyNoManifest") : message);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [open, step, zipBlob, idPrefix, selectedParentId, isPlanOnly, t]);

  const handleClose = useCallback(() => {
    // 作废任何在途预览/建树请求：关闭后才返回的结果不得污染下次打开的弹窗状态
    requestSeqRef.current += 1;
    setStep("select-file");
    setZipBlob(null);
    setPreview(null);
    setParentOptions([]);
    setSelectedParentId(defaultParentId);
    setIdPrefix("");
    setError(null);
    previewParamsRef.current = null;
    if (fileInputRef.current) fileInputRef.current.value = "";
    onClose();
  }, [onClose, defaultParentId]);

  const handleFileSelect = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // 每次选择都开启新一代请求；旧的在途请求据此作废
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    previewParamsRef.current = null;

    // The export/import transport is a ZIP archive — validate by extension/type.
    const isZip = file.type === "application/zip" || file.name.toLowerCase().endsWith(".zip");
    if (!isZip) {
      const lowerName = file.name.toLowerCase();
      setError(
        lowerName.endsWith(".md") || lowerName.endsWith(".markdown")
          ? t("import.localCopyNoManifest")
          : t("import.invalidFile"),
      );
      return;
    }

    try {
      setError(null);

      const previewResult = await apiPreviewImport(USER_ID, file);
      if (seq !== requestSeqRef.current) return; // 已关闭 / 已重新选包，丢弃本次结果
      setZipBlob(file);
      setPreview(previewResult);
      // 初始预览不传 parent_id，服务端按 root 绑定；默认父节点不是 root 时由下面的效果重发。
      previewParamsRef.current = { parentId: "root", idPrefix: "" };

      // Load parent options from current map
      const mapData = await apiGetMap(USER_ID);
      if (seq !== requestSeqRef.current) return;
      const options = buildParentOptions(mapData.nodes);
      setParentOptions(options);

      setStep("preview");
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      const message = err instanceof Error ? err.message : t("import.parseFailed");
      setError(/missing manifest\.json/i.test(message) ? t("import.localCopyNoManifest") : message);
    }
  }, [t]);

  const handleImport = useCallback(async () => {
    if (!zipBlob) return;
    // 与预览同代际：在途导入被关闭/重选后迟到返回不得再写状态或通知上层（D1）。
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setStep("importing");
    setError(null);

    // 纯计划包不挂树：父节点无意义，固定传 root（路由要求 parent_id，设计 §4.3 注明）
    const targetParentId = isPlanOnly ? "root" : selectedParentId;
    // 纯计划包没有页面要挂，ID 前缀同样无意义 ⇒ 一并忽略
    const targetIdPrefix = isPlanOnly ? undefined : (idPrefix || undefined);

    let result: PlanForkResult;
    try {
      // 导入前按当前目标重新取预览绑定：用户可能在确认前改过父/前缀，且不能依赖
      // 后台防抖预览恰好已返回，否则旧绑定会触发 PREVIEW_STALE。
      const bindingPreview = await apiPreviewImport(USER_ID, zipBlob, {
        id_prefix: targetIdPrefix,
        parent_id: targetParentId,
      });
      if (seq !== requestSeqRef.current) return;
      setPreview(bindingPreview);
      previewParamsRef.current = { parentId: targetParentId, idPrefix: targetIdPrefix ?? "" };

      result = await apiImportSubtree(
        USER_ID,
        targetParentId,
        zipBlob,
        targetIdPrefix,
        // F06：预览绑定；旧服务端不返回这两个字段时退化为旧行为。
        {
          ...(bindingPreview.operation_id ? { operation_id: bindingPreview.operation_id } : {}),
          ...(bindingPreview.preview_token ? { preview_token: bindingPreview.preview_token } : {}),
        },
      );
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      // 失败停在预览步：弹窗不关，用户可以直接换一个（比如纯计划包）重试
      setError(err instanceof Error ? err.message : t("import.importFailed"));
      setStep("preview");
      return;
    }
    if (seq !== requestSeqRef.current) return;

    // 服务端至此已落盘：先复位并关闭弹窗，再通知上层。通知回调若抛错，
    // 不得让 UI 谎报"导入失败"——那会诱导用户重复导入同一份包。
    handleClose();
    try {
      onImportComplete(result);
    } catch (err) {
      console.error("[ImportModal] onImportComplete threw after a successful import:", err);
    }
  }, [zipBlob, selectedParentId, idPrefix, onImportComplete, isPlanOnly, t, handleClose]);

  if (!open) return null;

  return (
    <div
      style={{
        position: "fixed", inset: 0, zIndex: 1000,
        background: "rgba(0,0,0,0.35)", display: "flex",
        alignItems: isMobile ? "flex-end" : "center",
        justifyContent: "center",
      }}
      onClick={handleClose}
    >
      <div
        style={{
          background: "#fff",
          borderRadius: isMobile ? "16px 16px 0 0" : 8,
          padding: 24,
          width: isMobile ? "100%" : undefined,
          minWidth: isMobile ? undefined : 400,
          maxWidth: isMobile ? undefined : 520,
          maxHeight: isMobile ? "90vh" : undefined,
          overflowY: isMobile ? "auto" : undefined,
          boxShadow: "0 4px 24px rgba(0,0,0,0.2)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ fontSize: 16, fontWeight: 600, marginBottom: 16 }}>
          {isPlanPackage ? t("import.titlePlan") : t("import.title")}
        </div>

        {error && (
          <div style={{
            fontSize: 13, color: "#d32f2f", background: "#ffebee",
            padding: "8px 12px", borderRadius: 4, marginBottom: 12,
          }}>
            {error}
          </div>
        )}

        {step === "select-file" && (
          <div>
            <div style={{ fontSize: 14, color: "#555", marginBottom: 16 }}>
              {t("import.selectHint")}
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".zip,application/zip"
              onChange={handleFileSelect}
              style={{ fontSize: 14, marginBottom: 16 }}
            />
          </div>
        )}

        {step === "preview" && preview && (
          <div>
            {isPlanPackage ? (
              <>
                <div style={{ fontSize: 14, marginBottom: 8 }} data-testid="import-plan-preview">
                  {t("import.previewPlan", {
                    goal: preview.plan_goal ?? "",
                    conceptCount: preview.plan_concept_count ?? 0,
                    appCount: preview.plan_application_count ?? 0,
                    extCount: preview.plan_extension_count ?? 0,
                    status: preview.plan_status ?? "",
                  })}
                </div>
                {kind === "plan-with-pages" && (
                  <div style={{ fontSize: 13, color: "#555", marginBottom: 12 }} data-testid="import-plan-pages">
                    {t("import.previewPlanPages", {
                      pageCount: preview.node_count ?? 0,
                      container: preview.root_label ?? "",
                    })}
                  </div>
                )}
              </>
            ) : (
              <div style={{ fontSize: 14, marginBottom: 12 }}>
                {preview.root_ids?.length ? (
                  <>
                    <strong>{preview.root_label}</strong> — {t("import.previewRoots", { rootCount: preview.root_ids.length, nodeCount: preview.node_count, htmlCount: preview.html_count })}
                  </>
                ) : (
                  <>
                    <strong>{preview.root_label}</strong> — {t("import.previewSingle", { nodeCount: preview.node_count, htmlCount: preview.html_count })}
                  </>
                )}
              </div>
            )}

            {(preview.note_count ?? 0) > 0 && (
              <div
                data-testid="import-note-stats"
                style={{
                  fontSize: 13, color: "#37474f", background: "#eceff1",
                  padding: "8px 12px", borderRadius: 4, marginBottom: 12,
                }}
              >
                <div>
                  {t("import.noteStats", {
                    notes: preview.note_count ?? 0,
                    assets: preview.note_asset_count ?? 0,
                  })}
                </div>
                {(preview.missing_note_assets ?? 0) > 0 && (
                  <div style={{ marginTop: 4, fontSize: 12, color: "#bf360c" }}>
                    {t("import.noteMissingAssets", { count: preview.missing_note_assets ?? 0 })}
                  </div>
                )}
                {(preview.external_note_images ?? 0) > 0 && (
                  <div style={{ marginTop: 4, fontSize: 12, color: "#555" }}>
                    {t("import.noteExternalImages", { count: preview.external_note_images ?? 0 })}
                  </div>
                )}
              </div>
            )}

            {((preview.conflicts ?? []).length) > 0 && (
              <div style={{
                fontSize: 13, color: "#e65100", background: "#fff3e0",
                padding: "8px 12px", borderRadius: 4, marginBottom: 12,
              }}>
                {t("import.conflictsFound", { count: (preview.conflicts ?? []).length })}
                <div style={{ marginTop: 4, fontSize: 12, color: "#666" }}>
                  {(preview.conflicts ?? []).slice(0, 5).map((id) => (
                    <div key={id}>{id} → {preview.proposed_id_map?.[id] ?? id}</div>
                  ))}
                  {(preview.conflicts ?? []).length > 5 && <div>{t("import.moreConflicts", { count: (preview.conflicts ?? []).length })}</div>}
                </div>
              </div>
            )}

            {preview.target_map_name && (
              <div style={{ fontSize: 13, color: "#555", marginBottom: 8 }} data-testid="import-target-map">
                {t("import.targetMap", { name: preview.target_map_name })}
              </div>
            )}

            {(preview.ignored_personal_files ?? 0) > 0 && (
              <div style={{
                fontSize: 13, color: "#6d4c41", background: "#efebe9",
                padding: "8px 12px", borderRadius: 4, marginBottom: 12,
              }} data-testid="import-ignored-personal">
                {t("import.ignoredPersonal", {
                  files: preview.ignored_personal_files ?? 0,
                  entries: preview.ignored_personal_entries ?? 0,
                })}
              </div>
            )}

            {(preview.external_refs?.length ?? 0) > 0 && (
              <div style={{ fontSize: 12, color: "#666", marginBottom: 12 }} data-testid="import-external-refs">
                {t("import.externalRefs", { count: preview.external_refs?.length ?? 0 })}
              </div>
            )}

            {isPlanPackage && ((preview.dead_links ?? 0) > 0) && (
              <div style={{
                fontSize: 13, color: "#e65100", background: "#fff3e0",
                padding: "8px 12px", borderRadius: 4, marginBottom: 12,
              }} data-testid="import-dead-links-warn">
                {t("import.deadLinksWarn", { count: preview.dead_links ?? 0 })}
              </div>
            )}

            {isPlanPackage && preview.parent_fallback && (
              <div style={{
                fontSize: 13, color: "#e65100", background: "#fff3e0",
                padding: "8px 12px", borderRadius: 4, marginBottom: 12,
              }} data-testid="import-parent-fallback-warn">
                {t("import.parentFallback")}
              </div>
            )}

            {/* 纯计划包不挂树 ⇒ 隐藏父下拉与 ID 前缀（设计 §4.3） */}
            {!isPlanOnly && (
              <div style={{ marginBottom: 12 }}>
                <label style={{ fontSize: 13, display: "block", marginBottom: 4 }}>
                  {isPlanPackage ? t("import.parentLabelPlan") : t("import.parentLabel")}
                </label>
                <select
                  data-testid="import-parent-select"
                  value={selectedParentId}
                  onChange={(e) => {
                    setSelectedParentId(e.target.value);
                  }}
                  style={{ width: "100%", padding: "6px 8px", fontSize: 13, borderRadius: 4, border: "1px solid #ddd" }}
                >
                  <option value="root">{t("import.rootOption")}</option>
                  {parentOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {"  ".repeat(opt.depth)}{opt.label}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {!isPlanOnly && (
              <div style={{ marginBottom: 16 }}>
                <label style={{ fontSize: 13, display: "block", marginBottom: 4 }}>
                  {t("import.idPrefixLabel")}
                </label>
                <input
                  type="text"
                  data-testid="import-id-prefix"
                  value={idPrefix}
                  onChange={(e) => {
                    setIdPrefix(e.target.value);
                  }}
                  placeholder={t("import.idPrefixPlaceholder")}
                  style={{ width: "100%", padding: "6px 8px", fontSize: 13, borderRadius: 4, border: "1px solid #ddd", boxSizing: "border-box" }}
                />
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                onClick={handleClose}
                style={{
                  padding: "8px 20px", border: "1px solid #ddd", borderRadius: 4,
                  background: "#fff", cursor: "pointer", fontSize: 14,
                }}
              >
                {t("common.cancel")}
              </button>
              <button
                onClick={handleImport}
                style={{
                  padding: "8px 20px", border: "none", borderRadius: 4,
                  background: "#4a90d9", color: "#fff",
                  cursor: "pointer", fontSize: 14,
                  fontWeight: 600,
                }}
              >
                {t("import.confirm")}
              </button>
            </div>
          </div>
        )}

        {step === "importing" && (
          <div style={{ fontSize: 14, color: "#555", textAlign: "center", padding: 20 }}>
            {t("import.importing")}
          </div>
        )}
      </div>
    </div>
  );
}

function buildParentOptions(
  nodes: Record<string, KnowledgeNode & { has_html: boolean; html_file?: string }>,
): ParentOption[] {
  const options: ParentOption[] = [];
  const visited = new Set<string>();

  const walk = (id: string, depth: number) => {
    if (visited.has(id)) return;
    visited.add(id);
    const node = nodes[id];
    if (!node) return;
    options.push({ id, label: node.label, depth });
    for (const childId of node.children) {
      walk(childId, depth + 1);
    }
  };

  for (const id of Object.keys(nodes)) {
    const node = nodes[id];
    if (node && !node.parent) {
      walk(id, 0);
    }
  }

  return options;
}
