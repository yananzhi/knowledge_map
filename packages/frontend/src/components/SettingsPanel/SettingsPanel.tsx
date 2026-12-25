import { useState, useEffect, useRef, useMemo } from "react";
import {
  apiGetConfig,
  apiUpdateConfig,
  apiUpdateAutoCompaction,
  apiReseed,
  apiAddLLMConfig,
  apiUpdateLLMConfig,
  apiDeleteLLMConfig,
  apiSetActiveLLM,
  apiTestConnectivity,
  apiListLlmModels,
  apiUpdateContentGen,
  apiGetBuildInfo,
  type BuildInfo,
} from "../../services/api/index.js";
import { openDebugDashboard } from "../../utils/open-debug.js";
import { useDeploymentMode } from "../../contexts/DeploymentModeContext.js";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import { LLMConfigFileSchema, LLM_CONFIG_FILE_FORMAT_VERSION, getThinkingCapability, getThinkingLevels, THINKING_EFFORT_LEVELS, type ThinkingEffortLevel } from "@knowledge-world/shared";
import { LLM_PRESETS, type LLMPreset } from "../../data/llm-presets.js";
import { useTranslation } from "react-i18next";
import i18n, { SUPPORTED_LANGUAGES, LANGUAGE_LABELS, type SupportedLanguage } from "../../i18n/index.js";
import { AboutSection } from "./AboutSection.js";

import { rankModelsByQuery } from "./settings-helpers.js";
import { PinButton } from "../Layout/PinButton.js";
import { LlmConnectionManager } from "./LlmConnectionManager.js";
import { getUserId } from "../../services/config.js";
import { connectionRequest, type LlmConnectionsResponse } from "../../services/api/llm-connections.js";

interface SettingsPanelProps {
  open: boolean;
  onClose: () => void;
  /** Called after any LLM config mutation (add/update/delete/set-active) */
  onConfigChanged?: () => void;
  /** Called when user clicks "Privacy Policy" link */
  onPrivacyPolicyClick?: () => void;
  /** Called when user clicks "EULA" link */
  onEulaClick?: () => void;
  pinned?: boolean;
  onPinnedChange?: (v: boolean) => void;
  llmTarget?: { configId?: string; add?: boolean };
  onReturnToChat?: () => void;
}

/** 盘上/导入的 thinking_effort 原值 → 表单态（非法值回落成默认；后端已拦，这里是防御）。 */
function toThinkingEffortFormValue(v: unknown): "" | ThinkingEffortLevel {
  return typeof v === "string" && (THINKING_EFFORT_LEVELS as ReadonlyArray<string>).includes(v)
    ? (v as ThinkingEffortLevel)
    : "";
}

type ViewState = "list" | "edit" | "add" | "preset-select";

export function SettingsPanel({ open, onClose, onConfigChanged, onPrivacyPolicyClick, onEulaClick, pinned, onPinnedChange, llmTarget, onReturnToChat }: SettingsPanelProps) {
  const { t } = useTranslation();
  const deploymentMode = useDeploymentMode();
  const isMobile = useIsMobile();
  const [view, setView] = useState<ViewState>("list");
  const [loading, setLoading] = useState(false);
  const [useConnectionManager, setUseConnectionManager] = useState(false);
  const [connectionDraftDirty, setConnectionDraftDirty] = useState(false);
  const closeSettings = () => {
    if (connectionDraftDirty && !window.confirm(t("settings.connections.discard", { defaultValue: "Discard unsaved changes?" }))) return;
    setConnectionDraftDirty(false);
    onClose();
  };
  const [visionOptions, setVisionOptions] = useState<Array<{ label: string; id: string; model: string }>>([]);
  const [llms, setLlms] = useState<Record<string, { protocol: string; provider: string; model: string; api_key: string; base_url: string; max_tokens?: number; proxy_url?: string; openai_store?: boolean; vision?: boolean; thinking_effort?: string }>>({});
  const [activeLlm, setActiveLlm] = useState<string | undefined>(undefined);
  const [introMode, setIntroMode] = useState<"simple" | "single-file">("simple");
  const [reviewMode, setReviewMode] = useState<"off" | "auto" | "always">("auto");
  const [pageGenStyle, setPageGenStyle] = useState<"diagram" | "animation">("diagram");
  const [selfCheckMode, setSelfCheckMode] = useState<"off" | "auto" | "always">("auto");
  // visual_review_mode（截图视觉审核，2026-10）：本版本**尚无 UI 开关**（UI 属 S5）。
  // 但 PUT /content-gen 是**全量替换**，若三个 handler 不回传该字段，
  // 用户通过导入/手改 config.json 设成 "off"/"always" 后，只要在设置里点任一
  // content_gen 开关就会被静默重置回 "auto"。所以此处必须先**回显**它。
  // 与 `vision: false` 被 PUT 抹掉是同一类 bug（见 S0.5）。
  const [visualReviewMode, setVisualReviewMode] = useState<"off" | "auto" | "always">("auto");
  /** 视觉审核用哪个 LLM（`llms` 的配置名）。空 = 自动挑一个声明支持图片的。 */
  const [visualReviewLlm, setVisualReviewLlm] = useState<string>("");
  const [language, setLanguage] = useState<SupportedLanguage>(i18n.language as SupportedLanguage ?? "zh-CN");
  const [autoCompactionEnabled, setAutoCompactionEnabled] = useState(false);
  const [autoCompactionSaving, setAutoCompactionSaving] = useState(false);
  const [autoCompactionSaveError, setAutoCompactionSaveError] = useState(false);
  const autoCompactionSavePending = useRef(false);

  /**
   * 声明了「支持图片输入」的配置名（S5.4 的模型选择器候选）。
   *
   * 候选口径与后端能力门**完全一致**：只有 `vision === true` 才可选
   * （`undefined` = 未知 = 后端也会跳过，选了也没用）。
   */
  const visionCapableNames = useMemo(
    () => Object.entries(llms).filter(([, c]) => c.vision === true).map(([n]) => n).sort(),
    [llms],
  );

  // Edit form state
  const [editOriginalName, setEditOriginalName] = useState(""); // name when editing started
  const [editName, setEditName] = useState("");
  const [protocol, setProtocol] = useState<"openai" | "openai-responses" | "anthropic" | "google">("openai");
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [maxTokens, setMaxTokens] = useState("");
  const [proxyUrl, setProxyUrl] = useState("");
  // 无状态模式（openai_store=false）：仅 openai-responses 协议显示。
  // UI 语义：checked = 发送 openai_store:false；unchecked = 不发送字段（SDK 默认有状态模式）。
  const [statelessMode, setStatelessMode] = useState(false);
  // 图片支持声明（2026-09-28 chat images）：checked = 发送 vision:true；
  // unchecked = 不发送字段（缺席=未知→放行，兼容老配置）。注意没有任何协议
  // 提供标准能力探测，只能由用户按模型文档勾选。
  const [vision, setVision] = useState(false);
  // vision 的第三态：盘上**显式写了 false**（只能来自导入或手改 config.json）。
  // 勾选框只有两态，表达不了它；若不单独记住，保存时因 PUT 全量替换语义会把
  // 该字段抹掉 → 语义从"拒收图片"静默翻回"放行"。记住后在未触碰勾选框时原样写回。
  // 用户一旦操作勾选框，本标志即失效（勾=支持，取消勾=回到未声明，保持既有语义）。
  const [visionExplicitFalse, setVisionExplicitFalse] = useState(false);
  // 思考强度（2026-10）："" = 默认（缺席，后端按 catalog 默认生效）；
  // 非空 = 显式档位。下拉只在模型命中 catalog 且协议为 openai 系时显示，
  // 选项按模型过滤（muse 无 off；deepseek 天花板 xhigh，SDK chat 上限无 max）。
  const [thinkingEffort, setThinkingEffort] = useState<"" | ThinkingEffortLevel>("");
  // 高级设置折叠：默认收起，不持久化；切协议/切预设/进编辑时重置收起。
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState("");
  const [saveMsgType, setSaveMsgType] = useState<"success" | "error">("success");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const [activePreset, setActivePreset] = useState<LLMPreset | null>(null);
  // Fetch-available-models state
  const [fetchingModels, setFetchingModels] = useState(false);
  const [modelList, setModelList] = useState<string[]>([]);
  const [modelListMsg, setModelListMsg] = useState<{ ok: boolean; msg: string } | null>(null);
  // 防重入锁：disabled 属性只在重渲后生效，同一 tick 内的连击仍可能触发第二次请求。
  const fetchingModelsRef = useRef(false);
  // 模型列表获取的"代次"计数器：任何会改变协议/base_url 视图的操作（切协议、切视图、
  // 导配置文件）都递增它。在途 fetch 返回时若代次已变，直接丢弃结果，防止旧协议的
  // 模型列表回填到新协议视图（竞态 → 下拉误导）。
  const modelListEpochRef = useRef(0);

  /** 清空已获取的模型列表与提示（切换协议/切换视图时避免旧列表误导）。 */
  const resetModelList = () => {
    modelListEpochRef.current++;
    setModelList([]);
    setModelListMsg(null);
  };

  // Ref for auto-focusing API Key input after preset selection
  const apiKeyInputRef = useRef<HTMLInputElement>(null);

  // File input ref for config import
  const importFileInputRef = useRef<HTMLInputElement>(null);

  // Desktop-only state: data directory
  const [desktopDataDir, setDesktopDataDir] = useState("");

  // Delete confirmation modal state (unified UI, replaces window.confirm)
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);

  // Build info (commit / version / buildTime) from backend /api/commit-id.
  // null = not loaded yet, false-ish via error string = unavailable.
  const [buildInfo, setBuildInfo] = useState<BuildInfo | null>(null);
  const [buildInfoError, setBuildInfoError] = useState(false);

  // Load build info when panel opens (best-effort — non-fatal if it fails)
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    apiGetBuildInfo()
      .then((info) => { if (!cancelled) { setBuildInfo(info); setBuildInfoError(false); } })
      .catch(() => { if (!cancelled) setBuildInfoError(true); });
    return () => { cancelled = true; };
  }, [open]);

  // Debug-dashboard shortcut: triple-clicking "关于" (handled in AboutSection)
  // fires onActivate -> fetches the cookie-gated DEBUG_TOKEN and opens
  // /debug?token=... in a new tab. `debugHint` is a transient failure message
  // rendered under the title (e.g. when DEBUG_TOKEN is unset).
  const [debugHint, setDebugHint] = useState<string | null>(null);
  const debugHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (debugHintTimerRef.current) clearTimeout(debugHintTimerRef.current);
    };
  }, []);

  const handleOpenDebugDashboard = async () => {
    const result = await openDebugDashboard();
    const hint = result === "opened" ? null : result === "disabled"
      ? "DEBUG_TOKEN 未配置，无法打开 Debug 页"
      : "Debug 页打开失败，请确认后端已启动";
    setDebugHint(hint);
    if (debugHintTimerRef.current) clearTimeout(debugHintTimerRef.current);
    if (hint) {
      debugHintTimerRef.current = setTimeout(() => setDebugHint(null), 4000);
    }
  };

  // Load data dir on mount (desktop mode)
  useEffect(() => {
    if (deploymentMode !== "desktop") return;
    const w = window as unknown as { electronAPI?: { getDataDir: () => Promise<string> } };
    w.electronAPI?.getDataDir().then(setDesktopDataDir).catch(() => setDesktopDataDir(t("settings.unknownDir")));
  }, [deploymentMode]);

  const handleSelectDataDir = async () => {
    const w = window as unknown as { electronAPI?: { selectDataDir: () => Promise<string | null> } };
    const selected = await w.electronAPI?.selectDataDir() ?? null;
    if (selected) {
      setDesktopDataDir(selected);
    }
  };

  // Load config when panel opens
  useEffect(() => {
    if (!open) return;
    loadConfig();
  }, [open]);

  const loadConfig = async (showLoading = true) => {
    if (showLoading) setLoading(true);
    try {
      const config = await apiGetConfig(getUserId());
      setUseConnectionManager(config._version >= 16);
      const loadedLlms = (config.llms ?? {}) as Record<string, { protocol: string; provider: string; model: string; api_key: string; base_url: string; max_tokens?: number; proxy_url?: string; openai_store?: boolean; thinking_effort?: string }>;
      const loadedActiveLlm = config.active_llm ?? undefined;
      setLlms(loadedLlms);
      setIntroMode(config.content_gen?.intro_generation_mode ?? "simple");
      setReviewMode(config.content_gen?.review_animation_mode ?? "auto");
      setPageGenStyle(config.content_gen?.page_generation_style ?? "diagram");
      setSelfCheckMode(config.content_gen?.self_check_mode ?? "auto");
      setAutoCompactionEnabled(config.auto_compaction_enabled ?? false);
      // 回显（本版本无 UI，但必须原样带回，否则被 PUT 全量替换重置为默认）
      setVisualReviewMode(config.content_gen?.visual_review_mode ?? "auto");
      if (config._version >= 16) {
        const loaded = await connectionRequest<LlmConnectionsResponse>(getUserId()).catch(() => null);
        setVisionOptions(loaded?.connections.flatMap(connection => connection.models.filter(row => row.vision === true).map(row => ({
          id: connection.id, model: row.model, label: `${connection.name} · ${row.model}`,
        }))) ?? []);
        const selection = config.content_gen?.visual_review_model;
        setVisualReviewLlm(selection ? JSON.stringify([selection.config_id, selection.model]) : "");
      } else {
        setVisualReviewLlm(config.content_gen?.visual_review_llm ?? "");
      }
      if (config.language) {
        setLanguage(config.language as SupportedLanguage);
      }

      // Auto-select when only one LLM config exists and none is active
      const entries = Object.entries(loadedLlms);
      if (config._version < 16 && !loadedActiveLlm && entries.length === 1) {
        const soleName = entries[0][0];
        setActiveLlm(soleName);
        // Persist the auto-selection to backend
        apiSetActiveLLM("default", soleName).catch(() => { /* ignore */ });
        onConfigChanged?.();
      } else {
        setActiveLlm(loadedActiveLlm);
      }
    } catch (err) {
      // ignore — non-fatal: config load failure leaves loading state cleared by finally
      console.warn("[SettingsPanel] loadConfig failed (showing partial/default state):", err instanceof Error ? err.message : String(err));
    } finally {
      if (showLoading) setLoading(false);
    }
  };

  // Enter edit mode for an existing config
  const enterEdit = (name: string) => {
    const cfg = llms[name];
    if (!cfg) return;
    setActivePreset(null);
    resetModelList();
    setEditOriginalName(name); // save original key for update API
    setEditName(name);
    setProtocol(cfg.protocol as "openai" | "openai-responses" | "anthropic" | "google");
    setProvider(cfg.provider ?? "");
    setModel(cfg.model ?? "");
    setApiKey(""); // Never prefill masked key — user must re-enter to change
    setBaseUrl(cfg.base_url ?? "");
    setMaxTokens(cfg.max_tokens ? String(cfg.max_tokens) : "");
    setProxyUrl(cfg.proxy_url ?? "");
    setStatelessMode(cfg.openai_store === false);
    setVision(cfg.vision === true);
    setVisionExplicitFalse(cfg.vision === false);
    setThinkingEffort(toThinkingEffortFormValue(cfg.thinking_effort));
    setShowAdvanced(false);
    setSaveMsg("");
    setTestResult(null);
    setView("edit");
  };

  // Enter add mode via preset selection
  const enterAdd = () => {
    setActivePreset(null);
    setView("preset-select");
  };

  // Enter add mode with custom (empty) config
  const enterAddCustom = () => {
    setActivePreset(null);
    resetModelList();
    setEditName("");
    setProtocol("openai");
    setProvider("");
    setModel("");
    setApiKey("");
    setBaseUrl("");
    setMaxTokens("");
    setProxyUrl("");
    // vision 三态必须随表单清零（同 enterAddFromPreset）：第三态标志若从上一次
    // 「编辑」残留，新建的 LLM 会被写上 vision:false —— 勾选框是未勾选外观，
    // 却把一个从未配置过 vision 的模型标成"拒收图片"，静默关掉用户发图能力。
    setVision(false);
    setVisionExplicitFalse(false);
    setThinkingEffort("");
    setShowAdvanced(false);
    setSaveMsg("");
    setTestResult(null);
    setView("add");
  };

  // Enter add mode from a preset — pre-fill all fields except API Key
  const enterAddFromPreset = (preset: LLMPreset) => {
    setActivePreset(preset);
    resetModelList();
    setEditName(preset.configName);
    setProtocol(preset.config.protocol);
    setProvider(preset.config.provider);
    setModel(preset.config.model);
    setApiKey("");
    setBaseUrl(preset.config.base_url);
    setMaxTokens(preset.config.max_tokens ? String(preset.config.max_tokens) : "");
    setProxyUrl(preset.config.proxy_url ?? "");
    // preset 不经过 handleProtocolChange，必须显式重置无状态模式，避免残留到非 responses 协议
    setStatelessMode(false);
    setVision(false);
    setVisionExplicitFalse(false);
    setThinkingEffort("");
    setShowAdvanced(false);
    setSaveMsg("");
    setTestResult(null);
    setView("add");
    // Auto-focus API Key input after React renders
    setTimeout(() => apiKeyInputRef.current?.focus(), 50);
  };

  const handleSave = async () => {
    if (!editName.trim()) {
      setSaveMsgType("error");
      setSaveMsg(t("settings.pleaseEnterName"));
      return;
    }

    if (view === "add" && !apiKey.trim()) {
      setSaveMsgType("error");
      setSaveMsg(t("settings.pleaseEnterApiKey"));
      return;
    }

    setSaving(true);
    setSaveMsg("");
    try {
      const configPayload: Record<string, unknown> = {
        protocol,
        ...(provider && { provider }),
        ...(model && { model }),
        ...(baseUrl && { base_url: baseUrl }),
      };

      const parsedMaxTokens = maxTokens.trim() ? Number(maxTokens.trim()) : undefined;
      if (parsedMaxTokens !== undefined && parsedMaxTokens >= 1 && parsedMaxTokens <= 131072) {
        configPayload.max_tokens = parsedMaxTokens;
      }

      // proxy_url: 可选；空串不发送（保持字段简洁）。用户清空即移除代理。
      if (proxyUrl.trim()) {
        configPayload.proxy_url = proxyUrl.trim();
      }

      // openai_store: 仅 openai-responses + 勾选时发送 false（无状态模式）；
      // 不勾选不发送（PUT 全量替换语义下字段被移除）。协议守卫防 statelessMode 残留泄漏。
      if (statelessMode && protocol === "openai-responses") {
        configPayload.openai_store = false;
      }

      // vision: 勾选时发送 true；不勾选不发送（缺席=未知→放行，兼容老配置）。
      // 例外：盘上原本显式 false 且用户未触碰勾选框 → 原样写回 false，
      // 否则会被 PUT 全量替换抹掉（false 与缺席语义不同：拒收 vs 放行）。
      if (vision) {
        configPayload.vision = true;
      } else if (visionExplicitFalse) {
        configPayload.vision = false;
      }

      // thinking_effort: 仅模型命中 catalog + openai 系协议 + 选中非默认时发送；
      // 缺席=后端按 catalog 默认生效。非法组合前端先拦（后端 zod 也会 400）。
      if (thinkingEffort !== "") {
        const cap = getThinkingCapability(model.trim());
        const protoOk = protocol === "openai" || protocol === "openai-responses";
        if (!cap || !protoOk || !(getThinkingLevels(model.trim(), protocol) as ReadonlyArray<string>).includes(thinkingEffort)) {
          setSaveMsgType("error");
          setSaveMsg(t("settings.thinkingEffortInvalid"));
          setSaving(false);
          return;
        }
        configPayload.thinking_effort = thinkingEffort;
      }

      // In edit mode: only include api_key if user entered a new one
      // (editing shows empty field — masked key from server must not be sent back)
      if (apiKey.trim()) {
        configPayload.api_key = apiKey.trim();
      }

      if (view === "add") {
        if (!configPayload.api_key) {
          setSaveMsgType("error");
          setSaveMsg(t("settings.pleaseEnterApiKey"));
          setSaving(false);
          return;
        }
        await apiAddLLMConfig("default", editName.trim(), configPayload);
        // 首次新增成功后切为编辑态：后续保存应走更新（PUT）而非再次新增（POST），
        // 否则二次保存会命中 POST /llms → 409 "already exists"（用户二次填代理等场景）。
        setEditOriginalName(editName.trim());
        setView("edit");
      } else {
        const newName = editName.trim() !== editOriginalName ? editName.trim() : undefined;
        await apiUpdateLLMConfig("default", editOriginalName, configPayload, newName);
        // Sync editOriginalName after save so subsequent saves use the correct key
        if (newName) {
          setEditOriginalName(newName);
        }
      }

      setSaveMsgType("success");
      setSaveMsg(t("settings.saved"));
      await loadConfig();
      onConfigChanged?.();
      setTimeout(() => setSaveMsg(""), 2000);
    } catch (err) {
      setSaveMsgType("error");
      setSaveMsg(t("settings.saveFailed", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!editName) return;
    setDeleteTarget(editName);
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const nameToDelete = deleteTarget;
    setDeleteTarget(null);
    try {
      await apiDeleteLLMConfig("default", nameToDelete);
      await loadConfig();
      onConfigChanged?.();
      setView("list");
    } catch (err) {
      setSaveMsgType("error");
      setSaveMsg(t("settings.deleteFailed", { error: err instanceof Error ? err.message : String(err) }));
    }
  };

  const handleSetActive = async (name: string | null) => {
    try {
      await apiSetActiveLLM("default", name);
      setActiveLlm(name ?? undefined);
      onConfigChanged?.();
    } catch (err) {
      console.error("Set active failed:", err);
    }
  };

  const handleExport = (name: string) => {
    const cfg = llms[name];
    if (!cfg) return;

    // 安全策略：永不导出真实 API Key，固定为空字符串
    const exportData = {
      _format: "kw-llm-config" as const,
      _version: LLM_CONFIG_FILE_FORMAT_VERSION,
      name,
      config: {
        protocol: cfg.protocol,
        provider: cfg.provider,
        model: cfg.model,
        api_key: "",
        base_url: cfg.base_url,
        ...(cfg.max_tokens != null && { max_tokens: cfg.max_tokens }),
        ...(cfg.proxy_url && { proxy_url: cfg.proxy_url }),
        ...(cfg.openai_store !== undefined && { openai_store: cfg.openai_store }),
        ...(cfg.vision !== undefined && { vision: cfg.vision }),
        ...(cfg.thinking_effort && { thinking_effort: cfg.thinking_effort }),
      },
    };

    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${name}.kw-llm.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Reset input so the same file can be re-selected
    if (importFileInputRef.current) importFileInputRef.current.value = "";

    try {
      const text = await file.text();
      const data = JSON.parse(text);

      const parsed = LLMConfigFileSchema.safeParse(data);
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => i.message).join("; ");
        setSaveMsg(t("settings.importFailedInvalid", { issues }));
        return;
      }

      const { name: importedName, config: importedConfig } = parsed.data;

      // 导入可能带不同协议/base_url，必须先清掉旧协议获取的 model 列表，防止下拉误导。
      resetModelList();
      // Fill form fields (not saved yet — user can modify before saving)
      setActivePreset(null);
      setEditName(importedName);
      setProtocol(importedConfig.protocol);
      setProvider(importedConfig.provider ?? "");
      setModel(importedConfig.model ?? "");
      setApiKey(importedConfig.api_key ?? "");
      setBaseUrl(importedConfig.base_url ?? "");
      setMaxTokens(importedConfig.max_tokens ? String(importedConfig.max_tokens) : "");
      setProxyUrl(importedConfig.proxy_url ?? "");
      // openai_store 仅在 openai-responses 时有效
      setStatelessMode(importedConfig.openai_store === false && importedConfig.protocol === "openai-responses");
      setVision(importedConfig.vision === true);
      setVisionExplicitFalse(importedConfig.vision === false);
      setThinkingEffort(toThinkingEffortFormValue(importedConfig.thinking_effort));
      setShowAdvanced(false);
      setSaveMsg(t("settings.importedCheckAndSave"));
      setTestResult(null);
      setView("add");
    } catch (err) {
      if (err instanceof SyntaxError) {
        setSaveMsg(t("settings.importFailedNotJson"));
      } else {
        setSaveMsg(t("settings.importFailed", { error: err instanceof Error ? err.message : String(err) }));
      }
    }
  };

  const handleSetIntroMode = async (mode: "simple" | "single-file") => {
    try {
      await apiUpdateContentGen("default", {
        intro_generation_mode: mode, review_animation_mode: reviewMode,
        page_generation_style: pageGenStyle, self_check_mode: selfCheckMode,
        visual_review_mode: visualReviewMode,
      });
      setIntroMode(mode);
    } catch (err) {
      setSaveMsgType("error");
      setSaveMsg(t("settings.settingsFailed", { error: err instanceof Error ? err.message : String(err) }));
      setTimeout(() => setSaveMsg(""), 3000);
    }
  };

  const handleSetReviewMode = async (mode: "off" | "auto" | "always") => {
    try {
      await apiUpdateContentGen("default", {
        intro_generation_mode: introMode, review_animation_mode: mode,
        page_generation_style: pageGenStyle, self_check_mode: selfCheckMode,
        visual_review_mode: visualReviewMode,
      });
      setReviewMode(mode);
    } catch (err) {
      setSaveMsgType("error");
      setSaveMsg(t("settings.settingsFailed", { error: err instanceof Error ? err.message : String(err) }));
      setTimeout(() => setSaveMsg(""), 3000);
    }
  };

  /**
   * S5.4：视觉审核开关 + 用哪个模型（两者共用一次 PUT）。
   *
   * ⚠️ 必须一次 PUT 带上**全部** content_gen 字段：后端是**全量替换**，
   * 少传一个就会把它重置成默认值（S0.5 与 S0 审查都踩过这个坑）。
   */
  const handleSetVisualReview = async (
    mode: "off" | "auto" | "always",
    llm: string,
  ): Promise<void> => {
    try {
      const selection = visionOptions.find(entry => JSON.stringify([entry.id, entry.model]) === llm);
      await apiUpdateContentGen(getUserId(), {
        intro_generation_mode: introMode,
        review_animation_mode: reviewMode,
        page_generation_style: pageGenStyle,
        self_check_mode: selfCheckMode,
        visual_review_mode: mode,
        // 空串表示"自动挑"，**不发该字段**（与 vision 三态同款语义：缺席 = 未声明）
        ...(selection ? { visual_review_model: { config_id: selection.id, model: selection.model } }
          : !useConnectionManager && llm ? { visual_review_llm: llm } : {}),
      }, undefined, useConnectionManager && llm.length === 0);
      setVisualReviewMode(mode);
      setVisualReviewLlm(llm);
      setSaveMsgType("success");
      setSaveMsg(t("settings.saved"));
      setTimeout(() => setSaveMsg(""), 2000);
    } catch (err) {
      setSaveMsgType("error");
      setSaveMsg(t("settings.settingsFailed", { error: err instanceof Error ? err.message : String(err) }));
      setTimeout(() => setSaveMsg(""), 3000);
    }
  };

  const handleSetPageGenStyle = async (style: "diagram" | "animation") => {    try {
      await apiUpdateContentGen("default", {
        intro_generation_mode: introMode, review_animation_mode: reviewMode,
        page_generation_style: style, self_check_mode: selfCheckMode,
        visual_review_mode: visualReviewMode,
      });
      setPageGenStyle(style);
    } catch (err) {
      setSaveMsgType("error");
      setSaveMsg(t("settings.settingsFailed", { error: err instanceof Error ? err.message : String(err) }));
      setTimeout(() => setSaveMsg(""), 3000);
    }
  };

  const handleLanguageChange = async (newLang: SupportedLanguage) => {
    const prevLang = language;
    setLanguage(newLang);
    i18n.changeLanguage(newLang);
    try {
      const config = await apiGetConfig("default");
      await apiUpdateConfig("default", { ...config, language: newLang });
      // After persisting the new language, re-seed example data so the
      // knowledge map / guidance appear in the chosen language. Only fires
      // when the user has not yet edited the map (see reSeedForLanguage).
      // On re-seed, reload so the freshly-copied seed data is read back in.
      try {
        const result = await apiReseed("default", newLang);
        if (result.reseeded) {
          window.location.reload();
          return;
        }
      } catch {
        // Re-seed failure is non-fatal: UI language already switched + saved.
        // The user may have existing data that blocks re-seed, which is fine.
      }
    } catch (err) {
      // Revert on failure
      setLanguage(prevLang);
      i18n.changeLanguage(prevLang);
      setSaveMsgType("error");
      setSaveMsg(t("settings.settingsFailed", { error: err instanceof Error ? err.message : String(err) }));
      setTimeout(() => setSaveMsg(""), 3000);
    }
  };

  const handleAutoCompactionChange = async (enabled: boolean) => {
    if (autoCompactionSavePending.current) return;
    autoCompactionSavePending.current = true;
    setAutoCompactionSaving(true);
    setAutoCompactionSaveError(false);
    const previous = autoCompactionEnabled;
    setAutoCompactionEnabled(enabled);
    try {
      await apiUpdateAutoCompaction(getUserId(), enabled);
    } catch {
      setAutoCompactionEnabled(previous);
      setAutoCompactionSaveError(true);
    } finally {
      autoCompactionSavePending.current = false;
      setAutoCompactionSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const payload: Record<string, unknown> = {
        protocol,
        ...(provider && { provider }),
        ...(model && { model }),
        ...(baseUrl && { base_url: baseUrl }),
      };

      const parsedMaxTokens = maxTokens.trim() ? Number(maxTokens.trim()) : undefined;
      if (parsedMaxTokens !== undefined && parsedMaxTokens >= 1 && parsedMaxTokens <= 131072) {
        payload.max_tokens = parsedMaxTokens;
      }

      if (proxyUrl.trim()) {
        payload.proxy_url = proxyUrl.trim();
      }

      // 与保存路径一致：无状态模式下测试连通性也携带 openai_store=false（协议守卫同上）
      if (statelessMode && protocol === "openai-responses") {
        payload.openai_store = false;
      }

      if (vision) {
        payload.vision = true;
      } else if (visionExplicitFalse) {
        payload.vision = false;
      }

      // 与保存路径一致：思考强度仅有效组合才带上；非法组合直接报错不发请求。
      if (thinkingEffort !== "") {
        const cap = getThinkingCapability(model.trim());
        const protoOk = protocol === "openai" || protocol === "openai-responses";
        if (!cap || !protoOk || !(getThinkingLevels(model.trim(), protocol) as ReadonlyArray<string>).includes(thinkingEffort)) {
          setTestResult({ ok: false, msg: t("settings.thinkingEffortInvalid") });
          setTesting(false);
          return;
        }
        payload.thinking_effort = thinkingEffort;
      }

      if (apiKey.trim()) {
        // User entered a new key — test with it
        payload.api_key = apiKey.trim();
      }

      // In edit mode, pass config name so backend can use stored key if no new key provided
      const configName = view === "edit" ? editOriginalName : undefined;

      const result = await apiTestConnectivity("default", payload, configName);
      if (result.ok) {
        setTestResult({ ok: true, msg: t("settings.connectionSuccess") });
      } else {
        setTestResult({ ok: false, msg: result.error || t("settings.unknownError") });
      }
    } catch (err) {
      setTestResult({ ok: false, msg: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  const handleProtocolChange = (value: "openai" | "openai-responses" | "anthropic" | "google") => {
    // 协议不同 → 模型空间不同，切换协议须清空旧列表，避免下拉误导。
    resetModelList();
    setProtocol(value);
    // 无状态模式仅对 openai-responses 有意义，切走协议时重置为默认（关闭）。
    if (value !== "openai-responses") setStatelessMode(false);
  };

  const handleFetchModels = async () => {
    if (fetchingModelsRef.current) return;
    if (!baseUrl.trim()) {
      setModelListMsg({ ok: false, msg: t("settings.fetchModelsBaseUrlHint") });
      return;
    }
    fetchingModelsRef.current = true;
    const requestEpoch = modelListEpochRef.current;
    setFetchingModels(true);
    setModelListMsg(null);
    try {
      const payload: Record<string, unknown> = {
        protocol,
        model: model.trim() || "list-models-probe",
        ...(provider && { provider }),
        ...(baseUrl && { base_url: baseUrl }),
      };
      if (apiKey.trim()) {
        payload.api_key = apiKey.trim();
      }
      if (proxyUrl.trim()) {
        payload.proxy_url = proxyUrl.trim();
      }
      const configName = view === "edit" ? editOriginalName : undefined;
      const result = await apiListLlmModels("default", payload, configName);
      // 在途期间协议/base_url 视图已变（切换协议/回到列表/导入），丢弃旧协议的结果。
      if (requestEpoch !== modelListEpochRef.current) return;
      if (result.ok) {
        // 后端不去重(直接透传 /models 响应);重复 id 会造成下拉行 React key 冲突
        // (排序重排时出现幻影重复行),在数据入口去重。
        const uniqueModels = Array.from(new Set(result.models));
        setModelList(uniqueModels);
        if (uniqueModels.length > 0) {
          setModelListMsg({ ok: true, msg: t("settings.fetchModelsSuccess", { count: uniqueModels.length }) });
        } else {
          setModelListMsg({ ok: false, msg: t("settings.fetchModelsEmpty") });
        }
      } else {
        setModelListMsg({ ok: false, msg: t("settings.fetchModelsFailed", { error: result.error || t("settings.unknownError") }) });
      }
    } catch (err) {
      if (requestEpoch === modelListEpochRef.current) {
        setModelListMsg({ ok: false, msg: t("settings.fetchModelsFailed", { error: err instanceof Error ? err.message : String(err) }) });
      }
    } finally {
      fetchingModelsRef.current = false;
      setFetchingModels(false);
    }
  };

  // 已获取的模型候选按输入内容排序(不过滤):最优匹配置顶,全部候选保留。
  const rankedModelList = useMemo(() => rankModelsByQuery(modelList, model), [modelList, model]);
  const showModelDropdown = modelList.length > 0;

  /** 选中下拉中的模型 → 回填输入框并收起下拉与提示。 */
  const handlePickModel = (id: string) => {
    setModel(id);
    resetModelList();
  };

  const inputStyle: React.CSSProperties = {
    width: "100%",
    padding: "6px 10px",
    border: "1px solid #ddd",
    borderRadius: 4,
    fontSize: 14,
    boxSizing: "border-box",
  };

  const labelStyle: React.CSSProperties = {
    display: "block",
    fontSize: 13,
    color: "#666",
    marginBottom: 4,
  };

  const entries = Object.entries(llms);

  return (
    <>
      {open && !(pinned && !isMobile) && (
        <div
          onClick={closeSettings}
          style={
            isMobile
              ? {
                  position: "fixed",
                  inset: 0,
                  backgroundColor: "rgba(0,0,0,0.3)",
                  zIndex: 100,
                }
              : {
                  position: "fixed",
                  top: 32,
                  left: 48,
                  right: 0,
                  bottom: 0,
                  backgroundColor: "rgba(0,0,0,0.15)",
                  zIndex: 100,
                }
          }
        />
      )}

      <div
        data-testid="settings-drawer"
        inert={!open}
        aria-hidden={!open}
        style={{
          position: "fixed",
          top: isMobile ? undefined : pinned ? 0 : 32,
          left: isMobile ? undefined : 48,
          bottom: 0,
          width: isMobile ? "100%" : 380,
          height: isMobile ? "100%" : undefined,
          backgroundColor: "#fff",
          borderRight: isMobile ? undefined : "1px solid #e0e0e0",
          borderTopLeftRadius: isMobile ? 0 : undefined,
          borderTopRightRadius: isMobile ? 0 : undefined,
          borderRadius: isMobile ? undefined : 0,
          zIndex: 101,
          transform: open
            ? (isMobile ? "translateY(0)" : "translateX(0)")
            : isMobile
              ? "translateY(100%)"
              : "translateX(calc(-100% - 48px))",
          transition: "transform 0.25s ease",
          pointerEvents: open ? "auto" : "none",
          display: "flex",
          flexDirection: "column",
          boxShadow: open ? (isMobile ? "0 -2px 8px rgba(0,0,0,0.1)" : "2px 0 8px rgba(0,0,0,0.1)") : "none",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: "12px 16px",
            borderBottom: "1px solid #e0e0e0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexShrink: 0,
          }}
        >
          <span style={{ fontSize: 16, fontWeight: 600 }}>
            {view === "list" ? t("settings.title") : view === "add" ? t("settings.addLlmConfig") : view === "preset-select" ? t("settings.selectProvider") : t("settings.editLlmConfig")}
          </span>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            {view !== "list" && (
              <button
                onClick={() => { setView("list"); loadConfig(); }}
                style={{
                  border: "none",
                  background: "#f0f0f0",
                  padding: "4px 10px",
                  borderRadius: 4,
                  fontSize: 13,
                  cursor: "pointer",
                }}
              >
                {t("common.back")}
              </button>
            )}
            {!isMobile && onPinnedChange && (
              <PinButton pinned={!!pinned} onToggle={() => onPinnedChange(!pinned)} />
            )}
            <button
              onClick={closeSettings}
              aria-label={t("common.close")}
              style={{
                border: "none",
                background: "transparent",
                fontSize: 20,
                cursor: "pointer",
                color: "#999",
                lineHeight: 1,
              }}
            >
              &times;
            </button>
          </div>
        </div>

        {/* Body */}
        <div style={{ flex: 1, overflow: "auto", padding: 16 }}>
          {loading ? (
            <div style={{ color: "#999", fontSize: 14 }}>{t("common.loading")}</div>
          ) : view === "list" ? (
            <>
              {/* Language selector */}
              <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 12, color: "#333" }}>{t("settings.language")}</div>
              <div style={{ display: "flex", gap: 8, marginBottom: 20 }}>
                {SUPPORTED_LANGUAGES.map((lang) => (
                  <button
                    key={lang}
                    onClick={() => handleLanguageChange(lang)}
                    style={{
                      flex: 1,
                      padding: "8px 12px",
                      borderRadius: 6,
                      border: language === lang ? "2px solid #4a90d9" : "1px solid #e0e0e0",
                      backgroundColor: language === lang ? "#f0f7ff" : "#fff",
                      color: language === lang ? "#4a90d9" : "#666",
                      fontSize: 13,
                      cursor: "pointer",
                      fontWeight: language === lang ? 600 : 400,
                    }}
                  >
                    {LANGUAGE_LABELS[lang]}
                  </button>
                ))}
              </div>

              <label style={{ display: "flex", alignItems: "flex-start", gap: 10, marginBottom: 24, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  data-testid="auto-compaction-toggle"
                  checked={autoCompactionEnabled}
                  disabled={autoCompactionSaving}
                  aria-busy={autoCompactionSaving}
                  onChange={(event) => void handleAutoCompactionChange(event.target.checked)}
                  aria-label={t("settings.autoCompaction.label", { defaultValue: "Automatically compact long chat sessions" })}
                />
                <span>
                  <span style={{ display: "block", fontSize: 14, fontWeight: 600, color: "#333" }}>
                    {t("settings.autoCompaction.label", { defaultValue: "Automatically compact long chat sessions" })}
                  </span>
                  <span style={{ display: "block", fontSize: 12, color: "#888", marginTop: 4 }}>
                    {t("settings.autoCompaction.hint", { defaultValue: "Uses an extra model request before a new turn when older text history is large. Image history is skipped." })}
                  </span>
                  {autoCompactionSaveError && (
                    <span role="alert" style={{ display: "block", fontSize: 12, color: "#c62828", marginTop: 4 }}>
                      {t("settings.autoCompaction.saveFailed", { defaultValue: "Could not save automatic compaction setting" })}
                    </span>
                  )}
                </span>
              </label>

              <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 12, color: "#333" }}>{t("settings.llmConfig")}</div>

              {useConnectionManager || llmTarget ? (
                <LlmConnectionManager userId={getUserId()} target={llmTarget} onDirtyChange={setConnectionDraftDirty} onReturn={onReturnToChat ?? onClose} onChanged={() => {
                  void loadConfig(false);
                  onConfigChanged?.();
                }} />
              ) : <>
              <div style={{ fontSize: 13, color: "#888", marginBottom: 8 }}>{t("settings.currentlyUsing")}:</div>

              {/* No LLM configured — show preset cards for quick setup */}
              {entries.length === 0 && (
                <div style={{ padding: "12px 0" }}>
                  <div style={{ fontSize: 13, color: "#d32f2f", marginBottom: 12 }}>
                    ⚠️ {t("settings.noLlmConfigured")}
                  </div>
                  {LLM_PRESETS.map((preset) => (
                    <div
                      key={preset.id}
                      onClick={() => enterAddFromPreset(preset)}
                      style={{
                        padding: "12px",
                        borderRadius: 8,
                        border: "1px solid #e0e0e0",
                        marginBottom: 8,
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                        transition: "border-color 0.15s, background-color 0.15s",
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.borderColor = "#4a90d9";
                        e.currentTarget.style.backgroundColor = "#f0f7ff";
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.borderColor = "#e0e0e0";
                        e.currentTarget.style.backgroundColor = "#fff";
                      }}
                    >
                      <span style={{ fontSize: 24, flexShrink: 0 }}>{preset.icon}</span>
                      <div style={{ flex: 1 }}>
                        <div style={{ fontSize: 14, fontWeight: 600, color: "#333" }}>{t(preset.nameKey)}</div>
                        <div style={{ fontSize: 12, color: "#888", marginTop: 2 }}>{t(preset.descriptionKey)}</div>
                      </div>
                    </div>
                  ))}
                  <div
                    onClick={enterAddCustom}
                    style={{
                      padding: "10px 12px",
                      borderRadius: 8,
                      border: "1px dashed #ccc",
                      cursor: "pointer",
                      textAlign: "center",
                      fontSize: 13,
                      color: "#888",
                      transition: "border-color 0.15s, color 0.15s",
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.borderColor = "#4a90d9";
                      e.currentTarget.style.color = "#4a90d9";
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.borderColor = "#ccc";
                      e.currentTarget.style.color = "#888";
                    }}
                  >
                    ✏️ {t("settings.customConfig")}
                  </div>
                </div>
              )}

              {/* User configs */}
              {entries.map(([name, cfg]) => {
                const isActive = activeLlm === name;
                return (
                  <div
                    key={name}
                    style={{
                      padding: "10px 12px",
                      borderRadius: 6,
                      border: isActive ? "2px solid #4a90d9" : "1px solid #e0e0e0",
                      marginBottom: 6,
                      backgroundColor: isActive ? "#f0f7ff" : "#fff",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                      <div
                        onClick={() => handleSetActive(name)}
                        style={{
                          width: 16,
                          height: 16,
                          borderRadius: "50%",
                          border: isActive ? "5px solid #4a90d9" : "2px solid #ccc",
                          flexShrink: 0,
                          cursor: "pointer",
                        }}
                      />
                      <div style={{ flex: 1 }}>
                        <div
                          onClick={() => handleSetActive(name)}
                          style={{ fontSize: 14, fontWeight: isActive ? 600 : 400, cursor: "pointer" }}
                        >
                          {name}
                        </div>
                        <div style={{ fontSize: 12, color: "#999", marginTop: 2 }}>
                          {cfg.model || cfg.provider || cfg.protocol}
                          {cfg.max_tokens ? ` · max_tokens: ${cfg.max_tokens}` : ""}
                          {cfg.thinking_effort ? ` · thinking: ${cfg.thinking_effort}` : ""}
                          {/* 徽标单独一个 testid：它是拼在行文本里的，
                              用 `getByText(/图片/)` 这类模糊查询会在面板别处也提到"图片"时误命中 */}
                          {cfg.vision ? (
                            <>
                              {" · "}
                              <span data-testid={`vision-badge-${name}`}>{t("settings.visionBadge")}</span>
                            </>
                          ) : (
                            ""
                          )}
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 4 }}>
                        <button
                          onClick={(e) => { e.stopPropagation(); handleExport(name); }}
                          style={{
                            border: "none",
                            background: "#f0f0f0",
                            padding: "4px 8px",
                            borderRadius: 4,
                            fontSize: 12,
                            cursor: "pointer",
                          }}
                        >
                          {t("settings.export")}
                        </button>
                        <button
                          onClick={(e) => { e.stopPropagation(); enterEdit(name); }}
                          style={{
                            border: "none",
                            background: "#f0f0f0",
                            padding: "4px 10px",
                            borderRadius: 4,
                            fontSize: 12,
                            cursor: "pointer",
                          }}
                        >
                          {t("settings.edit")}
                        </button>
                        <button
                          onClick={(e) => { e.stopPropagation(); setDeleteTarget(name); }}
                          data-testid={`delete-llm-${name}`}
                          style={{
                            border: "1px solid #ffcdd2",
                            background: "#fff",
                            color: "#d32f2f",
                            padding: "4px 8px",
                            borderRadius: 4,
                            fontSize: 12,
                            cursor: "pointer",
                          }}
                        >
                          {t("settings.delete")}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}


              <button
                onClick={enterAdd}
                style={{
                  width: "100%",
                  padding: "8px 0",
                  marginTop: 8,
                  backgroundColor: "#fff",
                  color: "#4a90d9",
                  border: "1px dashed #4a90d9",
                  borderRadius: 4,
                  fontSize: 14,
                  cursor: "pointer",
                }}
              >
                + {t("settings.addLlmConfig")}
              </button>

              <button
                onClick={() => importFileInputRef.current?.click()}
                data-testid="import-llm-config-button"
                style={{
                  width: "100%",
                  padding: "8px 0",
                  marginTop: 8,
                  backgroundColor: "#fff",
                  color: "#666",
                  border: "1px dashed #999",
                  borderRadius: 4,
                  fontSize: 13,
                  cursor: "pointer",
                }}
              >
                {t("settings.importFromFile")}
              </button>
              <div style={{ fontSize: 11, color: "#999", marginTop: 4, textAlign: "center" }}>
                {t("settings.importConfigHint")}
              </div>
              </>}

              {/* Desktop-only: Data directory selector */}
              {deploymentMode === "desktop" && (
                <>
                  <div style={{ fontSize: 14, fontWeight: 600, marginTop: 24, marginBottom: 12, color: "#333" }}>{t("settings.dataStorage")}</div>
                  <div style={{ fontSize: 13, color: "#888", marginBottom: 8 }}>{t("settings.dataDir")}</div>
                  <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <span
                      id="desktop-data-dir-path"
                      style={{
                        flex: 1,
                        padding: "6px 10px",
                        border: "1px solid #e0e0e0",
                        borderRadius: 4,
                        fontSize: 13,
                        color: "#555",
                        backgroundColor: "#fafafa",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {desktopDataDir}
                    </span>
                    <button
                      onClick={handleSelectDataDir}
                      style={{
                        padding: "6px 14px",
                        border: "1px solid #4a90d9",
                        borderRadius: 4,
                        backgroundColor: "#fff",
                        color: "#4a90d9",
                        fontSize: 13,
                        cursor: "pointer",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {t("settings.selectDir")}
                    </button>
                  </div>
                  <div style={{ fontSize: 11, color: "#999", marginTop: 4 }}>
                    {t("settings.dataDirHint")}
                  </div>
                </>
              )}

              {/* Content Generation Settings */}
              <div style={{ fontSize: 14, fontWeight: 600, marginTop: 24, marginBottom: 12, color: "#333" }}>{t("settings.contentGen")}</div>

              <div style={{ fontSize: 13, color: "#888", marginBottom: 8 }}>{t("settings.introGenMode")}</div>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  onClick={() => handleSetIntroMode("simple")}
                  style={{
                    flex: 1,
                    padding: "8px 12px",
                    borderRadius: 6,
                    border: introMode === "simple" ? "2px solid #4a90d9" : "1px solid #e0e0e0",
                    backgroundColor: introMode === "simple" ? "#f0f7ff" : "#fff",
                    color: introMode === "simple" ? "#4a90d9" : "#666",
                    fontSize: 13,
                    cursor: "pointer",
                    fontWeight: introMode === "simple" ? 600 : 400,
                  }}
                >
                  {t("settings.simpleGen")}
                </button>
                <button
                  onClick={() => handleSetIntroMode("single-file")}
                  style={{
                    flex: 1,
                    padding: "8px 12px",
                    borderRadius: 6,
                    border: introMode === "single-file" ? "2px solid #4a90d9" : "1px solid #e0e0e0",
                    backgroundColor: introMode === "single-file" ? "#f0f7ff" : "#fff",
                    color: introMode === "single-file" ? "#4a90d9" : "#666",
                    fontSize: 13,
                    cursor: "pointer",
                    fontWeight: introMode === "single-file" ? 600 : 400,
                  }}
                >
                  {t("settings.singleFileGen")}
                </button>
              </div>
              <div style={{ fontSize: 11, color: "#999", marginTop: 4 }}>
                {introMode === "simple" ? t("settings.simpleGenHint") : t("settings.singleFileGenHint")}
              </div>

              {/* Page Generation Style */}
              <div style={{ fontSize: 13, color: "#888", marginBottom: 8, marginTop: 16 }}>{t("settings.pageGenStyle")}</div>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  onClick={() => handleSetPageGenStyle("diagram")}
                  style={{
                    flex: 1,
                    padding: "8px 12px",
                    borderRadius: 6,
                    border: pageGenStyle === "diagram" ? "2px solid #4a90d9" : "1px solid #e0e0e0",
                    backgroundColor: pageGenStyle === "diagram" ? "#f0f7ff" : "#fff",
                    color: pageGenStyle === "diagram" ? "#4a90d9" : "#666",
                    fontSize: 13,
                    cursor: "pointer",
                    fontWeight: pageGenStyle === "diagram" ? 600 : 400,
                  }}
                >
                  {t("settings.diagramStyle")}
                </button>
                <button
                  onClick={() => handleSetPageGenStyle("animation")}
                  style={{
                    flex: 1,
                    padding: "8px 12px",
                    borderRadius: 6,
                    border: pageGenStyle === "animation" ? "2px solid #4a90d9" : "1px solid #e0e0e0",
                    backgroundColor: pageGenStyle === "animation" ? "#f0f7ff" : "#fff",
                    color: pageGenStyle === "animation" ? "#4a90d9" : "#666",
                    fontSize: 13,
                    cursor: "pointer",
                    fontWeight: pageGenStyle === "animation" ? 600 : 400,
                  }}
                >
                  {t("settings.animationStyle")}
                </button>
              </div>
              <div style={{ fontSize: 11, color: "#999", marginTop: 4 }}>
                {pageGenStyle === "diagram" ? t("settings.diagramStyleHint") : t("settings.animationStyleHint")}
              </div>

              {/* Page Review Settings */}
              <div style={{ fontSize: 13, color: "#888", marginBottom: 8, marginTop: 16 }}>{t("settings.pageReview")}</div>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  onClick={() => handleSetReviewMode("off")}
                  style={{
                    flex: 1,
                    padding: "8px 12px",
                    borderRadius: 6,
                    border: reviewMode === "off" ? "2px solid #4a90d9" : "1px solid #e0e0e0",
                    backgroundColor: reviewMode === "off" ? "#f0f7ff" : "#fff",
                    color: reviewMode === "off" ? "#4a90d9" : "#666",
                    fontSize: 13,
                    cursor: "pointer",
                    fontWeight: reviewMode === "off" ? 600 : 400,
                  }}
                >
                  {t("settings.off")}
                </button>
                <button
                  onClick={() => handleSetReviewMode("auto")}
                  style={{
                    flex: 1,
                    padding: "8px 12px",
                    borderRadius: 6,
                    border: reviewMode === "auto" ? "2px solid #4a90d9" : "1px solid #e0e0e0",
                    backgroundColor: reviewMode === "auto" ? "#f0f7ff" : "#fff",
                    color: reviewMode === "auto" ? "#4a90d9" : "#666",
                    fontSize: 13,
                    cursor: "pointer",
                    fontWeight: reviewMode === "auto" ? 600 : 400,
                  }}
                >
                  {t("settings.auto")}
                </button>
                <button
                  onClick={() => handleSetReviewMode("always")}
                  style={{
                    flex: 1,
                    padding: "8px 12px",
                    borderRadius: 6,
                    border: reviewMode === "always" ? "2px solid #4a90d9" : "1px solid #e0e0e0",
                    backgroundColor: reviewMode === "always" ? "#f0f7ff" : "#fff",
                    color: reviewMode === "always" ? "#4a90d9" : "#666",
                    fontSize: 13,
                    cursor: "pointer",
                    fontWeight: reviewMode === "always" ? 600 : 400,
                  }}
                >
                  {t("settings.always")}
                </button>
              </div>
              <div style={{ fontSize: 11, color: "#999", marginTop: 4 }}>
                {reviewMode === "off" && t("settings.offHint")}
                {reviewMode === "auto" && t("settings.autoHint")}
                {reviewMode === "always" && t("settings.alwaysHint")}
              </div>

              {/* S5.4 视觉审核（截图 → 视觉模型看像素）。
                  文案用 visualReview_* 而**不是** settings.off/auto/always：
                  后者被上面的动画审核三态占用，复用会让 getByText 命中多个元素。 */}
              <div style={{ fontSize: 13, color: "#888", marginBottom: 8, marginTop: 16 }}>
                {t("settings.visualReview")}
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                {(["off", "auto", "always"] as const).map((m) => {
                  // D-3：动画审核关了，视觉自检一并停用 ⇒ 置灰 + 说明
                  const disabled = reviewMode === "off";
                  const active = visualReviewMode === m;
                  return (
                    <button
                      key={m}
                      data-testid={`visual-review-mode-${m}`}
                      disabled={disabled}
                      onClick={() => void handleSetVisualReview(m, visualReviewLlm)}
                      style={{
                        flex: 1,
                        padding: "8px 12px",
                        borderRadius: 6,
                        border: active ? "2px solid #4a90d9" : "1px solid #e0e0e0",
                        backgroundColor: disabled ? "#f5f5f5" : active ? "#f0f7ff" : "#fff",
                        color: disabled ? "#bbb" : active ? "#4a90d9" : "#666",
                        fontSize: 13,
                        cursor: disabled ? "not-allowed" : "pointer",
                        fontWeight: active ? 600 : 400,
                      }}
                    >
                      {t(`settings.visualReview_${m}`)}
                    </button>
                  );
                })}
              </div>
              <div style={{ fontSize: 11, color: "#999", marginTop: 4 }} data-testid="visual-review-hint">
                {reviewMode === "off"
                  ? t("settings.visualReviewDisabledByAnimation")
                  : t(`settings.visualReviewHint_${visualReviewMode}`)}
              </div>

              {/* D-5：critic 用哪个模型。候选 = 声明支持图片的配置。 */}
              {visualReviewMode !== "off" && reviewMode !== "off" && (
                <div style={{ marginTop: 8 }} data-testid="visual-review-llm-picker">
                  <div style={{ fontSize: 12, color: "#888", marginBottom: 4 }}>
                    {t("settings.visualReviewModel")}
                  </div>
                  {(useConnectionManager ? visionOptions.length : visionCapableNames.length) === 0 && !visualReviewLlm ? (
                    // 没有候选时**明示**，不要让用户对着空下拉框猜
                    <div style={{ fontSize: 11, color: "#d9822b" }} data-testid="visual-review-no-model">
                      {t("settings.visualReviewNoModel")}
                    </div>
                  ) : (
                    <select
                      data-testid="visual-review-llm-select"
                      value={visualReviewLlm}
                      onChange={(e) => void handleSetVisualReview(visualReviewMode, e.target.value)}
                      style={{ width: "100%", padding: "6px 8px", borderRadius: 6, border: "1px solid #e0e0e0", fontSize: 13 }}
                    >
                      <option value="">{t("settings.visualReviewModelAuto")}</option>
                      {useConnectionManager ? visionOptions.map(option => {
                        const key = JSON.stringify([option.id, option.model]);
                        return <option key={key} value={key}>{option.label}</option>;
                      }) : visionCapableNames.map(name => <option key={name} value={name}>{name}</option>)}
                      {useConnectionManager && visualReviewLlm && !visionOptions.some(option => JSON.stringify([option.id, option.model]) === visualReviewLlm) &&
                        <option value={visualReviewLlm}>{t("settings.visualReviewNoModel")}</option>}
                    </select>
                  )}
                </div>
              )}

              {/* Phase6：旧 batch_mode / guided_learning 开关 UI 已删除（字段见 V13 迁移）。 */}

              {/* Legal links */}
              <div style={{ fontSize: 14, fontWeight: 600, marginTop: 24, marginBottom: 12, color: "#333" }}>{t("settings.legalPrivacy")}</div>
              <div style={{ display: "flex", gap: 16 }}>
                <button
                  onClick={onPrivacyPolicyClick}
                  style={{
                    padding: "8px 16px",
                    borderRadius: 6,
                    border: "1px solid #e0e0e0",
                    backgroundColor: "#fff",
                    color: "#4a90d9",
                    fontSize: 13,
                    cursor: "pointer",
                    textDecoration: "none",
                  }}
                >
                  {t("legal.privacyPolicy")}
                </button>
                <button
                  onClick={onEulaClick}
                  style={{
                    padding: "8px 16px",
                    borderRadius: 6,
                    border: "1px solid #e0e0e0",
                    backgroundColor: "#fff",
                    color: "#4a90d9",
                    fontSize: 13,
                    cursor: "pointer",
                    textDecoration: "none",
                  }}
                >
                  {t("legal.eula")}
                </button>
              </div>

              {/* Skill 管理已移到左侧栏独立面板 SkillsPanel（变更 2026-09-18） */}

              {/* About — git commit / version / build time */}
              <AboutSection
                buildInfo={buildInfo}
                buildInfoError={buildInfoError}
                t={t}
                onActivate={handleOpenDebugDashboard}
                hint={debugHint}
              />
            </>
          ) : view === "preset-select" ? (
            /* Preset selection view */
            <>
              <div style={{ fontSize: 13, color: "#888", marginBottom: 12 }}>
                {t("settings.selectProviderHint")}
              </div>

              {LLM_PRESETS.map((preset) => (
                <div
                  key={preset.id}
                  onClick={() => enterAddFromPreset(preset)}
                  style={{
                    padding: "14px 12px",
                    borderRadius: 8,
                    border: "1px solid #e0e0e0",
                    marginBottom: 8,
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: 12,
                    transition: "border-color 0.15s, background-color 0.15s",
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.borderColor = "#4a90d9";
                    e.currentTarget.style.backgroundColor = "#f0f7ff";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.borderColor = "#e0e0e0";
                    e.currentTarget.style.backgroundColor = "#fff";
                  }}
                >
                  <span style={{ fontSize: 28, flexShrink: 0 }}>{preset.icon}</span>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 14, fontWeight: 600, color: "#333" }}>{t(preset.nameKey)}</div>
                    <div style={{ fontSize: 12, color: "#888", marginTop: 2 }}>{t(preset.descriptionKey)}</div>
                  </div>
                  <span style={{ fontSize: 16, color: "#ccc" }}>›</span>
                </div>
              ))}

              <div
                onClick={enterAddCustom}
                style={{
                  padding: "12px",
                  borderRadius: 8,
                  border: "1px dashed #ccc",
                  cursor: "pointer",
                  textAlign: "center",
                  fontSize: 13,
                  color: "#888",
                  marginTop: 4,
                  transition: "border-color 0.15s, color 0.15s",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.borderColor = "#4a90d9";
                  e.currentTarget.style.color = "#4a90d9";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.borderColor = "#ccc";
                  e.currentTarget.style.color = "#888";
                }}
              >
                ✏️ {t("settings.customConfig")}
              </div>
            </>
          ) : (
            /* Edit / Add form */
            <>

              {/* Config name */}
              <div style={{ marginBottom: 12 }}>
                <label style={labelStyle}>{t("settings.configName")}</label>
                <input
                  type="text"
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  placeholder={t("settings.configNamePlaceholder")}
                  style={inputStyle}
                />
              </div>

              <h3 style={{ fontSize: 14, margin: "16px 0 12px 0", color: "#333" }}>{t("settings.modelParams")}</h3>

              <div style={{ marginBottom: 12 }}>
                <label style={labelStyle}>{t("settings.baseUrl")}</label>
                <input
                  type="text"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder={protocol === "openai-responses" ? "https://opencode.ai/zen/go/v1" : "https://api.deepseek.com"}
                  style={inputStyle}
                  data-testid="base-url-input"
                />
                {protocol === "openai-responses" && (
                  <div style={{ fontSize: 11, color: "#e6a23c", marginTop: 2 }} data-testid="base-url-responses-hint">
                    ⚠️ {t("settings.responsesBaseUrlHint")}
                  </div>
                )}
              </div>

              <div style={{ marginBottom: 12 }}>
                <label style={labelStyle}>{t("settings.protocol")}</label>
                <select
                  value={protocol}
                  onChange={(e) => handleProtocolChange(e.target.value as "openai" | "openai-responses" | "anthropic" | "google")}
                  style={{ ...inputStyle, height: 32 }}
                >
                  <option value="openai">{t("settings.openaiCompatible")}</option>
                  <option value="openai-responses">{t("settings.openaiResponses")}</option>
                  <option value="anthropic">Anthropic</option>
                  <option value="google">Google Gemini</option>
                </select>
                <div style={{ fontSize: 11, color: "#999", marginTop: 4 }}>
                  {t("settings.protocolHint")}
                </div>
              </div>

              <div style={{ marginBottom: 12 }}>
                <label style={labelStyle}>{t("settings.provider")}</label>
                <input
                  type="text"
                  value={provider}
                  onChange={(e) => setProvider(e.target.value)}
                  placeholder="deepseek"
                  style={inputStyle}
                />
              </div>

              <div style={{ marginBottom: 12 }}>
                <label style={labelStyle}>{t("settings.apiKey")}</label>
                <input
                  ref={apiKeyInputRef}
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={view === "edit" ? t("settings.apiKeyEmptyKeep") : "sk-..."}
                  style={inputStyle}
                />
                {view === "edit" && (
                  <div style={{ fontSize: 11, color: "#999", marginTop: 2 }}>
                    {t("settings.apiKeyEditHint")}
                  </div>
                )}
                {view === "add" && activePreset && (
                  <div style={{ fontSize: 11, color: "#4a90d9", marginTop: 2 }}>
                    {t(activePreset.apiKeyHintKey)}
                    {" — "}
                    <a
                      href={activePreset.apiKeyUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ color: "#4a90d9", textDecoration: "underline" }}
                    >
                      {t("settings.getApiKey")}
                    </a>
                  </div>
                )}
              </div>

              <div style={{ marginBottom: 12 }}>
                <label style={labelStyle}>{t("settings.model")}</label>
                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    type="text"
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    placeholder="deepseek-v4-pro"
                    style={{ ...inputStyle, flex: 1 }}
                    data-testid="model-input"
                    aria-label="Model"
                  />
                  <button
                    onClick={handleFetchModels}
                    disabled={fetchingModels || !baseUrl.trim()}
                    style={{
                      flexShrink: 0,
                      padding: "6px 14px",
                      backgroundColor: fetchingModels || !baseUrl.trim() ? "#f5f5f5" : "#fff",
                      color: fetchingModels || !baseUrl.trim() ? "#999" : "#4a90d9",
                      border: `1px solid ${fetchingModels || !baseUrl.trim() ? "#ccc" : "#4a90d9"}`,
                      borderRadius: 4,
                      fontSize: 13,
                      cursor: fetchingModels || !baseUrl.trim() ? "not-allowed" : "pointer",
                      whiteSpace: "nowrap",
                    }}
                    data-testid="fetch-models-button"
                  >
                    {fetchingModels ? t("settings.fetchingModels") : t("settings.fetchModels")}
                  </button>
                </div>
                {showModelDropdown && (
                  <div
                    data-testid="models-dropdown"
                    style={{
                      marginTop: 4,
                      border: "1px solid #e0e0e0",
                      borderRadius: 4,
                      maxHeight: 180,
                      overflowY: "auto",
                      backgroundColor: "#fff",
                    }}
                  >
                    {rankedModelList.map((id) => (
                      <div
                        key={id}
                        data-testid="model-option"
                        title={id}
                        onClick={() => handlePickModel(id)}
                        style={{
                          padding: "6px 10px",
                          fontSize: 13,
                          cursor: "pointer",
                          color: "#333",
                          borderBottom: "1px solid #f5f5f5",
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                        onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = "#f0f7ff"; }}
                        onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = "#fff"; }}
                      >
                        {id}
                      </div>
                    ))}
                  </div>
                )}
                {modelListMsg && (
                  <div
                    style={{
                      fontSize: 11,
                      color: modelListMsg.ok ? "#4caf50" : "#e6a23c",
                      marginTop: 4,
                      wordBreak: "break-word",
                    }}
                    data-testid="model-list-msg"
                  >
                    {modelListMsg.msg}
                  </div>
                )}
                {!baseUrl.trim() && !modelListMsg && (
                  <div style={{ fontSize: 11, color: "#999", marginTop: 4 }}>
                    {t("settings.fetchModelsBaseUrlHint")}
                  </div>
                )}
                {view === "add" && activePreset?.modelHintKey && (
                  <div style={{ fontSize: 11, color: "#e6a23c", marginTop: 2 }}>
                    ⚠️ {t(activePreset.modelHintKey)}
                  </div>
                )}
              </div>

              {/* 高级设置：代理地址 / 输出上限 / 无状态模式（仅 responses），默认收起，不填也可保存 */}
              <div style={{ marginBottom: 12 }}>
                <div
                  onClick={() => setShowAdvanced((v) => !v)}
                  data-testid="advanced-settings-toggle"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    fontSize: 13,
                    color: "#666",
                    cursor: "pointer",
                    userSelect: "none",
                    padding: "6px 0",
                  }}
                >
                  <span style={{ fontSize: 11, color: "#999" }}>{showAdvanced ? "▼" : "▶"}</span>
                  {t("settings.advancedSettings")}
                </div>
                {showAdvanced && (
                  <div
                    data-testid="advanced-settings-body"
                    style={{
                      border: "1px solid #eee",
                      borderRadius: 6,
                      padding: "12px 10px 2px 10px",
                      marginTop: 4,
                      backgroundColor: "#fafafa",
                    }}
                  >
                    <div style={{ marginBottom: 12 }}>
                      <label style={labelStyle}>{t("settings.proxyUrl")}</label>
                      <input
                        type="text"
                        value={proxyUrl}
                        onChange={(e) => setProxyUrl(e.target.value)}
                        placeholder="http://127.0.0.1:7890"
                        style={{ ...inputStyle, backgroundColor: "#fff" }}
                      />
                      <div style={{ fontSize: 11, color: "#999", marginTop: 2 }}>
                        {t("settings.proxyUrlHint")}
                      </div>
                    </div>

                    <div style={{ marginBottom: 12 }}>
                      <label style={labelStyle}>{t("settings.maxTokens")}</label>
                      <input
                        type="number"
                        value={maxTokens}
                        onChange={(e) => setMaxTokens(e.target.value)}
                        placeholder={t("settings.maxTokensHint")}
                        min={1}
                        max={131072}
                        style={{ ...inputStyle, backgroundColor: "#fff" }}
                      />
                      <div style={{ fontSize: 11, color: "#999", marginTop: 2 }}>
                        {t("settings.maxTokensDetail")}
                      </div>
                    </div>

                    {protocol === "openai-responses" && (
                      <div style={{ marginBottom: 12 }}>
                        <label style={{ ...labelStyle, display: "flex", alignItems: "center", gap: 8 }}>
                          <input
                            type="checkbox"
                            data-testid="openai-store-checkbox"
                            checked={statelessMode}
                            onChange={(e) => setStatelessMode(e.target.checked)}
                          />
                          {t("settings.openaiStoreMode")}
                        </label>
                        <div style={{ fontSize: 11, color: "#999", marginTop: 2 }}>
                          {t("settings.openaiStoreHint")}
                        </div>
                      </div>
                    )}

                    {/* 图片支持声明（2026-09-28 chat images）：全协议可见 */}
                    <div style={{ marginBottom: 12 }}>
                      <label style={{ ...labelStyle, display: "flex", alignItems: "center", gap: 8 }}>
                        <input
                          type="checkbox"
                          data-testid="vision-checkbox"
                          checked={vision}
                          onChange={(e) => {
                            setVision(e.target.checked);
                            // 用户一旦触碰勾选框，就用勾选框表达意图：
                            // 勾 = 支持（true）；取消勾 = 回到未声明（不发送字段）。
                            setVisionExplicitFalse(false);
                          }}
                        />
                        {t("settings.visionLabel")}
                      </label>
                      <div style={{ fontSize: 11, color: "#999", marginTop: 2 }}>
                        {t("settings.visionHint")}
                      </div>
                    </div>

                    {/* 思考强度（2026-10）：仅 catalog 命中 + openai 系协议时可见，选项按模型+协议过滤 */}
                    {(() => {
                      const cap = (protocol === "openai" || protocol === "openai-responses")
                        ? getThinkingCapability(model.trim())
                        : undefined;
                      if (!cap) return null;
                      const levels = getThinkingLevels(model.trim(), protocol);
                      const defaultDisplay = cap.defaultLevel === "omit"
                        ? t("settings.thinkingEffortOmit")
                        : cap.defaultLevel;
                      return (
                        <div style={{ marginBottom: 12 }}>
                          <label style={labelStyle}>{t("settings.thinkingEffortLabel")}</label>
                          <select
                            data-testid="thinking-effort-select"
                            value={thinkingEffort}
                            onChange={(e) => setThinkingEffort(e.target.value as "" | ThinkingEffortLevel)}
                            style={{ ...inputStyle, backgroundColor: "#fff" }}
                          >
                            <option value="">
                              {t("settings.thinkingEffortDefault", { value: defaultDisplay })}
                            </option>
                            {levels.map((lv) => (
                              <option key={lv} value={lv}>{lv}</option>
                            ))}
                          </select>
                          <div style={{ fontSize: 11, color: "#999", marginTop: 2 }}>
                            {t("settings.thinkingEffortHint")}
                          </div>
                          {cap.requiresResponses && protocol !== "openai-responses" && (
                            <div style={{ fontSize: 11, color: "#c00", marginTop: 2 }}>
                              {t("settings.thinkingEffortResponsesOnly")}
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                )}
              </div>

              <button
                onClick={handleSave}
                disabled={saving}
                style={{
                  width: "100%",
                  padding: "8px 0",
                  backgroundColor: saving ? "#ccc" : "#4a90d9",
                  color: "#fff",
                  border: "none",
                  borderRadius: 4,
                  fontSize: 14,
                  cursor: saving ? "not-allowed" : "pointer",
                }}
              >
                {saving ? t("settings.saving") : t("common.save")}
              </button>

              {saveMsg && (
                <div
                  style={{
                    marginTop: 8,
                    fontSize: 13,
                    color: saveMsgType === "error" ? "red" : "#4caf50",
                    textAlign: "center",
                  }}
                >
                  {saveMsg}
                </div>
              )}

              <div style={{ marginTop: 12 }}>
                <button
                  onClick={handleTest}
                  disabled={testing}
                  style={{
                    width: "100%",
                    padding: "8px 0",
                    backgroundColor: testing ? "#ccc" : "#6c757d",
                    color: "#fff",
                    border: "none",
                    borderRadius: 4,
                    fontSize: 14,
                    cursor: testing ? "not-allowed" : "pointer",
                  }}
                >
                  {testing ? t("settings.testing") : t("settings.testConnectivity")}
                </button>
              </div>

              {testResult && (
                <div
                  style={{
                    marginTop: 8,
                    fontSize: 13,
                    color: testResult.ok ? "#4caf50" : "red",
                    textAlign: "center",
                    wordBreak: "break-word",
                  }}
                >
                  {testResult.msg}
                </div>
              )}

              {view === "edit" && (
                <div style={{ marginTop: 24, borderTop: "1px solid #e0e0e0", paddingTop: 16 }}>
                  <button
                    onClick={handleDelete}
                    style={{
                      width: "100%",
                      padding: "8px 0",
                      backgroundColor: "#fff",
                      color: "#d32f2f",
                      border: "1px solid #d32f2f",
                      borderRadius: 4,
                      fontSize: 14,
                      cursor: "pointer",
                    }}
                  >
                    {t("settings.deleteThisConfig")}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Delete confirmation modal — unified style with SharedOverlays */}
      {deleteTarget && (
        <div
          style={{
            position: "fixed", inset: 0, zIndex: 1000,
            background: "rgba(0,0,0,0.35)", display: "flex",
            alignItems: isMobile ? "flex-end" : "center",
            justifyContent: "center",
          }}
          onClick={() => setDeleteTarget(null)}
        >
          <div
            style={{
              background: "#fff",
              borderRadius: isMobile ? "16px 16px 0 0" : 8,
              padding: 24,
              minWidth: isMobile ? undefined : 320,
              width: isMobile ? "100%" : undefined,
              maxWidth: isMobile ? 400 : undefined,
              boxShadow: "0 4px 24px rgba(0,0,0,0.2)",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ fontSize: 16, fontWeight: 600, marginBottom: 12 }}>{t("common.confirm")}</div>
            <div style={{ fontSize: 14, color: "#555", marginBottom: 20 }}>
              {t("settings.deleteConfirm", { name: deleteTarget })}
            </div>
            <div style={{ display: "flex", justifyContent: isMobile ? "center" : "flex-end", gap: 8 }}>
              <button
                onClick={() => setDeleteTarget(null)}
                style={{
                  padding: "10px 24px", border: "1px solid #ddd", borderRadius: 4,
                  background: "#fff", cursor: "pointer", fontSize: 14,
                  minHeight: 44,
                }}
              >
                {t("common.cancel")}
              </button>
              <button
                onClick={handleConfirmDelete}
                data-testid="confirm-delete-llm"
                style={{
                  padding: "10px 24px", border: "none", borderRadius: 4,
                  background: "#d32f2f", color: "#fff",
                  cursor: "pointer", fontSize: 14, fontWeight: 600,
                  minHeight: 44,
                }}
              >
                {t("common.delete")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Hidden file input for config import */}
      <input
        ref={importFileInputRef}
        type="file"
        accept=".kw-llm.json,.json"
        style={{ display: "none" }}
        onChange={handleImportFile}
      />
    </>
  );
}
