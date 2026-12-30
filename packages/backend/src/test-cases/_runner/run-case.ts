import fse from "fs-extra";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { TestContext } from "../../agents/test-context.js";
import { createMockModel, type MockLLMResponse, type MockToolCallTransform } from "../../agents/mock-llm.js";
import { executeAgentFlow, type SSEEvent, type SkillBatchFlowOverrides } from "../../agents/agent-flow.js";
import { collectSSEEvents } from "../../agents/sse-helpers.js";
import type { ToolExecutedInfo } from "../../agents/wrapTool.js";
import { loadTestConfig, resolveActiveRealLLM, type TestConfig } from "./test-config.js";
import { MapService } from "../../services/map-service.js";
import { GitStateService } from "../../services/git-state-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { NoteService } from "../../services/notes/note-service.js";
import { NoteStore } from "../../services/notes/note-store.js";
import { NoteAssets } from "../../services/notes/note-assets.js";
import { createNoteToolWiring, type NoteToolWiring } from "../../agents/tools/context.js";
import { NOTE_TOOL_PROMPT_RULES } from "../../agents/tools/note-tools.js";
import { CURRENT_DATA_VERSION, type CurrentContext, type SelectionContext } from "@knowledge-world/shared";
import { BASE_SYSTEM_PROMPT, buildSystemPrompt } from "../../agents/context.js";
import type { AgentContext } from "../../agents/context.js";
import { createAgentTools } from "../../agents/tools.js";
import { createSkillRegistry } from "../../agents/skills/loader.js";
import { SKILL_ASSEMBLY } from "../../agents/skills/assembly-table.js";
import { BATCH_SKILL } from "../../agents/skills/batch/definition.js";
import { LEARNING_SKILL } from "../../agents/skills/learning/definition.js";
import { SKILL_ACTIVATE_PROTOCOL, SKILL_ACTIVATE_LEARNING_APPEND } from "../../agents/agent-flow.js";
import { buildNextRunSystem } from "../../agents/runtime/skill-loop.js";
import { CREATE_NODE_LIMIT, UNICODE_MATH_PATTERN, SENSITIVE_KEYWORDS } from "../../agents/guard.js";
import { LOOP_BREAKER_CONFIG } from "../../agents/loop-breaker.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { VisualReviewHook } from "../../agents/visual-review/pipeline/build-hook.js";
import { buildSubAgentLlmConfig } from "../../agents/tools/subagent-llm-config.js";
import {
  type RealMode,
  type RecordedResponses,
  type StepRecording,
  type BackgroundStepRecording,
  type ToolResultRecording,
  SkipCaseError,
  createRecordingModel,
  createStrictReplayModel,
  buildStepRecording,
  stepRecordingToMockResponse,
  computePromptHash,
  loadRecordedResponses,
  saveRecordedResponses,
  shouldPersistRecording,
  shouldWarnNoWrite,
  noWriteWarning,
} from "./recording-model.js";
import {
  computeHeaderHash,
  computePromptTextHash,
  buildToolSchemaSidecar,
  verifyHeaderSidecars,
  exportHeaderSidecars,
  HeaderDriftError,
  type CurrentHeaderPayload,
} from "./header-sidecar.js";
import { checkReplayDivergence } from "./replay-divergence.js";

// ---------------------------------------------------------------------------
// Case definition types (mirrors case.json structure)
// ---------------------------------------------------------------------------

export interface InitialDataNode {
  id: string;
  label: string;
  parent: string;
  status?: "unvisited" | "mastered" | "need_review";
  children?: string[];
  level?: "primary" | "middle" | "high" | "college" | "general";
  grade?: string;
  tags?: string[];
  html?: string;
  html_filename?: string;
  /** Path to an external HTML file (relative to case directory) to copy as HTML content.
   *  Takes precedence over `html` for writing the file. The filename is derived from
   *  `html_filename` or `id`, matching the `html` field behavior. */
  html_content_file?: string;
  html_files?: string[];
  node_type?: string;
  /** page:note 种子节点的身份（缺省随机生成）。 */
  note_uid?: string;
  viz_files?: string[];
}

export interface CaseDefinition {
  id: string;
  name: string;
  description?: string;
  mode: "mock" | "real";
  user_id?: string;
  steps: Array<{
    user_message: string;
    selected_node_id?: string | null;
    /** 本轮聊天输入区三槽快照（测试当前界面上下文注入/工具路由）。 */
    current_context?: CurrentContext;
    /** 本轮携带的划选引用卡片（含每卡片 instruction；测试卡片-要求配对注入）。 */
    selection_contexts?: SelectionContext[];
    /** V1 空间用例：本 step 跑在哪张图（mapId；"@名称" 按清单显示名解析，供接入类随机 id 用）。声明 v1_space 时必填。 */
    map_id?: string;
  }>;
  /**
   * V1 多图空间声明（缺席 = V0 单用户空间，老行为不变）。
   * seed 目前支持 "two-maps"（A/B 双图 + 指纹页）、"two-maps-move"
   *（前者 + function 移入 B）、"two-maps-crash"（前者 + copy 发布到 committing 未 finalize）、
   * "migrated-v0"（V14 旧目录真迁移 + B 同名异义节点）、
   * "zip-import"（A 子树导出再导入 B）、"legacy-import"（站外旧目录接入为副本）
   * 与 "perf-split"（约 2210 节点 A + 拆出约 221 节点 B），
   * 见 _fixtures/multi-map/fixtures.ts。
   */
  v1_space?: {
    seed: string;
  };
  initial_data?: InitialDataNode[] | null;
  mock_responses?: MockLLMResponse[];
  options?: {
    introGenerationMode?: "simple" | "single-file";
    /** P4: 按用例设审核档（R-T1/R-T2 需 off；缺席=auto，与生产默认一致）。 */
    reviewAnimationMode?: "off" | "auto" | "always";
    /** 启用与测试会话共用的地图锁，供后台主 Agent 交接验收。 */
    sharedMapService?: boolean;
    /** 装配无绑定目标的笔记工具（create_note），验证 Agent 自选父节点新建 Markdown 笔记。 */
    noteTools?: boolean;
  };
  expected?: CaseExpected;
}

export interface CaseExpected {
  sse_events?: string[];
  tool_calls?: Array<{ tool_name: string; result: string }>;
  data?: Record<string, DataAssertion>;
}

export interface DataAssertion {
  exists?: boolean;
  fields?: Record<string, any>;
  contains_file_ext?: string;
  contains?: string[];
  not_contains?: string[];
}

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

export interface StepResult {
  sseEvents: SSEEvent[];
  userMessage: string;
  /** display = 工具返回的可读文案（判据文本如"未收录/无已登记前置"在此）；旧调用方不受影响。 */
  toolCalls: Array<{ tool_name: string; args: Record<string, unknown>; result: string; display?: string }>;
  aiText: string;
}

export interface RunResultSnapshot {
  case_id: string;
  user_id: string;
  mode: "mock" | "real";
  ran_at: string;
  steps: Array<{
    user_message: string;
    sse_events: string[];
    tool_calls: Array<{ tool_name: string; args: Record<string, unknown>; result: string }>;
    ai_text: string;
  }>;
}

export interface CaseResult {
  steps: StepResult[];
  dataDir: string;
  userId: string;
  mode: "mock" | "real";
  /**
   * P0-2：deferSave 模式下的显式写盘闭包。测试文件在断言全过后调用；
   * 断言抛错则调不到，录制不被方差覆盖。非 deferSave 时为 undefined。
   */
  saveRecording?: () => Promise<void>;
}

/**
 * V1 用例的数据空间上下文（P0-1 真模型读指纹）。
 *
 * agent 拿到的就是生产 request-scope 解析后的形状：dataDir=`<space>/maps`、
 * 目录键=mapId；技能/LLM 配置走共享设置（`<space>/settings`）。
 */
interface V1CaseSpace {
  readonly spaceRoot: string;
  readonly mapsDir: string;
  readonly mapCtx: TestContext;
}

// ---------------------------------------------------------------------------
// Run options
// ---------------------------------------------------------------------------

export interface RunCaseOptions {
  forceMode?: "mock" | "real";
  realMode?: RealMode;
  userId?: string;
  dataRootDir?: string;
  introGenerationMode?: "simple" | "single-file";
  /** P4: 覆盖审核档（缺席读 caseDef.options，再缺席=auto）。 */
  reviewAnimationMode?: "off" | "auto" | "always";
  /** B4 Skill 长程接线（默认 true，与生产路由对齐；mock 安全：canned mock 不调 activate_skill）。 */
  skillBatch?: boolean | SkillBatchFlowOverrides;
  /**
   * P0-2：推迟写盘。true 时 runCase 跑完不写盘，把写盘闭包放在结果的
   * saveRecording 里，由调用方在断言全过后显式调用（断言失败则不写）。
   * 闭包内部仍受 shouldPersistRecording 约束（仅显式 record 模式真写）。
   */
  deferSave?: boolean;
  /**
   * P1-6：回放 divergence 契约加严。true 时回放执行结果与录制不一致直接抛
   * ReplayDivergenceError（默认 false = 老行为只 warn）。三试点先行。
   */
  strictToolResults?: boolean;
  /**
   * 视觉审核 E2E 接线（默认 false = 老行为，零影响）。
   * true 时 runner 像生产路由一样组装视觉审核钩子并传进 agent-flow，
   * 让用例能验证"截图 → critic → 报告落盘"整条回路。
   * ⚠️ 开关打开 ≠ 回路会跑：用例仍需满足门禁（mode 非 off、review_animation_mode 非 off、
   * 真实页面落盘、critic 模型有 vision+key、Chromium 可用）。
   */
  visualReview?: boolean;
  /**
   * 视觉审核开关（仅 `visualReview: true` 时写入 content_gen；缺省 "auto"，与生产默认一致）。
   * E2E 建议显式传 "always"，去掉 auto 下的门禁变量。
   */
  visualReviewMode?: "off" | "auto" | "always";
  /**
   * 并发/崩溃夹具钩子：在真实或回放 Agent 的每个 SSE 事件产生后按序 await。
   * 用于在两次工具调用之间由另一个 writer 修改盘面（E2 观察门等）。
   */
  onEvent?: (event: SSEEvent, ctx: CaseEventHookContext) => Promise<void> | void;
  /**
   * 工具级夹具钩子：每个工具（含 silent 工具如 get_node）执行后按序 await，
   * 可在下一次工具调用前由另一 writer 修改盘面。
   */
  onToolExecuted?: (info: ToolExecutedInfo, ctx: CaseEventHookContext) => Promise<void> | void;
}

export interface CaseEventHookContext {
  readonly stepIndex: number;
  readonly userId: string;
  readonly dataDir: string;
  readonly caseId: string;
}

async function collectEventsWithHook(
  generator: AsyncIterable<SSEEvent>,
  onEvent: RunCaseOptions["onEvent"],
  ctx: CaseEventHookContext,
): Promise<SSEEvent[]> {
  const events: SSEEvent[] = [];
  for await (const event of generator) {
    events.push(event);
    if (onEvent) await onEvent(event, ctx);
  }
  return events;
}

interface BackgroundModelRecorders {
  planner: ReturnType<typeof createRecordingModel>;
  subAgent: ReturnType<typeof createRecordingModel>;
  mainAgent: ReturnType<typeof createRecordingModel>;
  readonly subAgentByTask: Map<string, ReturnType<typeof createRecordingModel>>;
  readonly mainAgentByTask: Map<string, ReturnType<typeof createRecordingModel>>;
}

function asSkillBatchOverrides(value: boolean | SkillBatchFlowOverrides): SkillBatchFlowOverrides {
  return typeof value === "object" ? value : {};
}

function withBackgroundModelOverrides(
  value: boolean | SkillBatchFlowOverrides,
  overrides: Pick<SkillBatchFlowOverrides, "plannerModelOverride" | "subAgentModelOverride" | "mainAgentModelOverride" | "subAgentModelOverrideForTask" | "mainAgentModelOverrideForTask">,
): SkillBatchFlowOverrides {
  return { ...asSkillBatchOverrides(value), ...overrides };
}

function createBackgroundModelRecorders(llmConfig: Record<string, unknown>): {
  readonly recorders: BackgroundModelRecorders;
  readonly overrides: Pick<SkillBatchFlowOverrides, "plannerModelOverride" | "subAgentModelOverride" | "mainAgentModelOverride" | "subAgentModelOverrideForTask" | "mainAgentModelOverrideForTask">;
} {
  const recorders: BackgroundModelRecorders = {
    planner: createRecordingModel(llmConfig),
    subAgent: createRecordingModel(llmConfig),
    mainAgent: createRecordingModel(llmConfig),
    subAgentByTask: new Map(),
    mainAgentByTask: new Map(),
  };
  return {
    recorders,
    overrides: {
      plannerModelOverride: recorders.planner.model,
      subAgentModelOverride: recorders.subAgent.model,
      mainAgentModelOverride: recorders.mainAgent.model,
      subAgentModelOverrideForTask: (taskId) => {
        let recorder = recorders.subAgentByTask.get(taskId);
        if (!recorder) {
          recorder = createRecordingModel(llmConfig);
          recorders.subAgentByTask.set(taskId, recorder);
        }
        return recorder.model;
      },
      mainAgentModelOverrideForTask: (taskId) => {
        let recorder = recorders.mainAgentByTask.get(taskId);
        if (!recorder) {
          recorder = createRecordingModel(llmConfig);
          recorders.mainAgentByTask.set(taskId, recorder);
        }
        return recorder.model;
      },
    },
  };
}

function createBackgroundReplayOverrides(recording?: BackgroundStepRecording, transformToolCalls?: MockToolCallTransform): Pick<
  SkillBatchFlowOverrides,
  "plannerModelOverride" | "subAgentModelOverride" | "mainAgentModelOverride" | "subAgentModelOverrideForTask" | "mainAgentModelOverrideForTask"
> {
  return {
    plannerModelOverride: createStrictReplayModel(recording?.planner ?? [], { transformToolCalls }),
    subAgentModelOverride: createStrictReplayModel(recording?.subAgent ?? [], { transformToolCalls }),
    mainAgentModelOverride: createStrictReplayModel(recording?.mainAgent ?? [], { transformToolCalls }),
    subAgentModelOverrideForTask: (taskId) => createStrictReplayModel(recording?.subAgentByTask?.[taskId] ?? [], { transformToolCalls }),
    mainAgentModelOverrideForTask: (taskId) => createStrictReplayModel(recording?.mainAgentByTask?.[taskId] ?? [], { transformToolCalls }),
  };
}

function createBatchIdReplayTransform(dataDir: string, userId: string): MockToolCallTransform {
  const service = new TaskBatchService(dataDir);
  return async (toolCalls) => {
    if (!toolCalls.some((call) => typeof call.args.batch_id === "string" && call.args.batch_id.startsWith("batch-"))) {
      return [...toolCalls];
    }
    const batchIds = await service.listBatches(userId);
    if (batchIds.length !== 1) {
      throw new Error(`Replay batch ID remapping expected one isolated batch, found ${batchIds.length}`);
    }
    const currentBatchId = batchIds[0];
    return toolCalls.map((call) => {
      if (typeof call.args.batch_id !== "string" || !call.args.batch_id.startsWith("batch-")) return call;
      return { ...call, args: { ...call.args, batch_id: currentBatchId } };
    });
  };
}

function serializeBackgroundRecorders(
  recorders: BackgroundModelRecorders | undefined,
): BackgroundStepRecording {
  return {
    planner: recorders?.planner.getRecordedRounds() ?? [],
    subAgent: recorders?.subAgent.getRecordedRounds() ?? [],
    mainAgent: recorders?.mainAgent.getRecordedRounds() ?? [],
    subAgentByTask: Object.fromEntries([...(recorders?.subAgentByTask ?? [])].map(([taskId, recorder]) => [taskId, recorder.getRecordedRounds()])),
    mainAgentByTask: Object.fromEntries([...(recorders?.mainAgentByTask ?? [])].map(([taskId, recorder]) => [taskId, recorder.getRecordedRounds()])),
  };
}

// ---------------------------------------------------------------------------
// Default root children (5 subjects)
// ---------------------------------------------------------------------------

const DEFAULT_SUBJECTS = [
  { id: "math", label: "数学" },
  { id: "chinese", label: "语文" },
  { id: "english", label: "英语" },
  { id: "science", label: "科学" },
  { id: "general", label: "通识" },
];

const VALID_LLM_CONFIG = {
  protocol: "openai" as const,
  provider: "mock",
  model: "mock-model",
  apiKey: "test-key",
  baseUrl: "http://localhost:1234/v1",
};

// ---------------------------------------------------------------------------
// Derive userId from caseId
// ---------------------------------------------------------------------------

function deriveUserId(caseId: string): string {
  return `case-${caseId}`;
}

/** V1 map_id 别名解析："@显示名" → 清单 id（接入类种子 id 随机、名固定）。
 * 必须恰好命中一张图，否则 fail-loud（缺失/重名都是种子 bug）。 */
async function resolveMapAliasByName(
  spaceRoot: string,
  caseId: string,
  stepIndex: number,
  name: string,
): Promise<string> {
  const { MapCatalogSchema } = await import("@knowledge-world/shared");
  const catalog = MapCatalogSchema.parse(
    await fse.readJson(path.join(spaceRoot, "catalog.json")),
  );
  const hits = catalog.maps.filter((m) => m.name === name);
  if (hits.length !== 1) {
    throw new Error(
      `用例 ${caseId} step[${stepIndex}] 的 map_id 别名 @${name} 命中 ${hits.length} 张图（期望恰好 1 张）`,
    );
  }
  return hits[0].id;
}

/** 确保用例用户有活跃 session（对齐生产：路由层在 turn 开始前建 session）。
 *  返回 sessionId，供 executeAgentFlow 透传——否则需要会话上下文的工具
 * （如 ask_user 经 rawLog 取 sessionId）会因无 session 而直接报错。 */
async function ensureCaseSession(ctx: TestContext, userId: string): Promise<string | undefined> {
  const index = await ctx.chatService.readIndex(userId);
  if (!index.active_session_id) {
    await ctx.chatService.createSession(userId);
    const next = await ctx.chatService.readIndex(userId);
    return next.active_session_id;
  }
  return index.active_session_id;
}

/**
 * 用例级笔记工具装配（options.noteTools）：无绑定目标，Agent 自己选 parent_id。
 * 与生产 chat-send-routes 的 map scope 分支同构（NoteService + 无 target wiring）。
 */
function buildCaseNoteTools(args: {
  readonly dataDir: string;
  readonly dirKey: string;
  readonly userId: string;
  readonly mapId: string | null;
  readonly mapService: MapService;
  readonly sessionId?: string | null;
}): NoteToolWiring {
  const scope = { userId: args.userId, mapId: args.mapId };
  const store = new NoteStore(args.dataDir, args.dirKey, scope);
  const service = new NoteService({
    mapService: args.mapService,
    gitService: new GitStateService(args.dataDir),
    store,
    assets: new NoteAssets({ dataDir: args.dataDir, dirKey: args.dirKey, scope }),
    dirKey: args.dirKey,
    mapDir: store.mapDir,
    scope,
    canWrite: true,
  });
  return createNoteToolWiring(service, null, args.sessionId ?? null);
}

// ---------------------------------------------------------------------------
// Seed initial_data nodes into a fresh user map
// ---------------------------------------------------------------------------

async function seedInitialData(
  dataDir: string, userId: string, initialData: InitialDataNode[], caseDir: string
): Promise<void> {
  const mapService = new MapService(dataDir);
  for (const node of initialData) {
    if (node.node_type === "page:note") {
      await mapService.addNoteNode(userId, node.parent, {
        id: node.id,
        label: node.label,
        node_type: "page:note",
        note_uid: node.note_uid ?? randomUUID(),
        status: node.status ?? "unvisited",
        children: node.children ?? [],
        level: node.level ?? "general",
        grade: node.grade,
        tags: node.tags ?? [],
        guidance: null,
        _version: CURRENT_DATA_VERSION,
      });
      continue;
    }
    const hasHtmlContent = !!(node.html || node.html_content_file);
    await mapService.addNode(userId, node.parent, {
      id: node.id,
      label: node.label,
      parent: node.parent === "root" ? undefined : node.parent,
      status: node.status ?? "unvisited",
      children: node.children ?? [],
      relations: [],
      level: node.level ?? "general",
      grade: node.grade,
      tags: node.tags ?? [],
      node_type: (node.node_type as "knowledge" | "page:intro" | "page:review" | "page:quiz" | "page:reference" | "page:other") ?? "knowledge",
      html_files: hasHtmlContent ? [(node.html_filename ?? node.id) + ".html"] : (node.html_files ?? []),
      guidance: null,
      _version: CURRENT_DATA_VERSION,
    });
    if (node.html_content_file) {
      const filename = (node.html_filename ?? node.id) + ".html";
      const nodeDir = path.join(dataDir, userId, "nodes", node.id);
      await fse.ensureDir(nodeDir);
      const sourcePath = path.resolve(caseDir, node.html_content_file);
      await fse.copy(sourcePath, path.join(nodeDir, filename));
    } else if (node.html) {
      const filename = (node.html_filename ?? node.id) + ".html";
      const nodeDir = path.join(dataDir, userId, "nodes", node.id);
      await fse.ensureDir(nodeDir);
      await fse.writeFile(path.join(nodeDir, filename), node.html, "utf-8");
    } else if (node.html_files && node.html_files.length > 0) {
      // If html_files are specified but no html content, create placeholder files
      const nodeDir = path.join(dataDir, userId, "nodes", node.id);
      await fse.ensureDir(nodeDir);
      for (const hf of node.html_files) {
        if (!(await fse.pathExists(path.join(nodeDir, hf)))) {
          await fse.writeFile(path.join(nodeDir, hf), "", "utf-8");
        }
      }
    }
    // Seed viz files if specified
    if (node.viz_files && node.viz_files.length > 0) {
      const vizDir = path.join(dataDir, userId, "nodes", node.id, "viz");
      await fse.ensureDir(vizDir);
      for (const vizFile of node.viz_files) {
        await fse.writeFile(path.join(vizDir, vizFile), `<!DOCTYPE html><html><body>viz placeholder</body></html>`, "utf-8");
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Seed case skills (87 系)：用例目录下 skills-seed/ 若存在，原样拷入用户 skills/。
// 无该目录 ⇒ 零行为变化（既有用例不受影响）。
// ---------------------------------------------------------------------------

async function seedSkillsDir(dataDir: string, userId: string, caseDir: string): Promise<void> {
  const src = path.join(caseDir, "skills-seed");
  if (!(await fse.pathExists(src))) return;
  await fse.copy(src, path.join(dataDir, userId, "skills"));
}

// ---------------------------------------------------------------------------
// Resolve LLM config from test-config or env
// ---------------------------------------------------------------------------

async function resolveLLMConfig(testConfig: TestConfig | null): Promise<Record<string, unknown>> {
  // 档案优先（TEST_REAL_LLM_PROFILE）：多模型对比时按名字取配置；未设档案时保持旧路径。
  const active = resolveActiveRealLLM(testConfig);
  if (active.model) {
    const llm = active.model;
    const llmExtra = llm as unknown as Record<string, unknown>;
    return {
      protocol: llm.protocol ?? "anthropic",
      provider: llm.provider ?? "huolilink",
      model: llm.model ?? "GLM-5.1",
      apiKey: llm.api_key ?? process.env.LLM_API_KEY ?? "",
      baseUrl: llm.base_url ?? "https://www.huolilink.com",
      api_key: llm.api_key ?? process.env.LLM_API_KEY ?? "",
      base_url: llm.base_url ?? "https://www.huolilink.com",
      proxy_url: llmExtra.proxy_url ?? process.env.LLM_PROXY_URL,
      max_tokens: llmExtra.max_tokens,
      openai_store: llmExtra.openai_store,
      // 视觉能力声明必须保留：下游写盘与 critic 门禁只认 `vision === true`，
      // 这里重建对象时漏掉它 ⇒ 即使 test-config 勾了 vision 也会被判无能力。
      vision: (llm as any).vision ?? llmExtra.vision ?? false,
    };
  }
  if (!testConfig?.real_llm || testConfig.real_llm === "env_default") {
    const envApiKey = process.env.LLM_API_KEY;
    if (!envApiKey) {
      throw new Error(
        'Real LLM mode requested but no test-config.json real_llm config found and LLM_API_KEY env var is not set. ' +
        'Create test-config.json with real_llm config or set LLM_API_KEY environment variable.'
      );
    }
    return {
      protocol: (process.env.LLM_PROTOCOL as "openai" | "anthropic") ?? "anthropic",
      provider: process.env.LLM_PROVIDER ?? "huolilink",
      model: process.env.LLM_MODEL ?? "GLM-5.1",
      apiKey: envApiKey,
      baseUrl: process.env.LLM_BASE_URL ?? "https://www.huolilink.com",
      vision: (process.env.LLM_VISION ?? "").toLowerCase() === "true",
    };
  }
  if (typeof testConfig.real_llm === "object") {
    const llm = testConfig.real_llm;
    const llmExtra = llm as unknown as Record<string, unknown>;
    return {
      protocol: llm.protocol ?? "anthropic",
      provider: llm.provider ?? "huolilink",
      model: llm.model ?? "GLM-5.1",
      apiKey: llm.api_key ?? process.env.LLM_API_KEY ?? "",
      baseUrl: llm.base_url ?? "https://www.huolilink.com",
      api_key: llm.api_key ?? process.env.LLM_API_KEY ?? "",
      base_url: llm.base_url ?? "https://www.huolilink.com",
      proxy_url: llmExtra.proxy_url ?? process.env.LLM_PROXY_URL,
      max_tokens: llmExtra.max_tokens,
      openai_store: llmExtra.openai_store,
      // 同上：vision 必须保留（见 active 分支注释）。
      vision: (llm as any).vision ?? llmExtra.vision ?? false,
    };
  }
  throw new Error(`Unsupported real_llm config value: ${testConfig.real_llm}`);
}

// ---------------------------------------------------------------------------
// Step model resolution — decides how to handle each step in real mode
// ---------------------------------------------------------------------------

type StepModelResult =
  | { type: "mock"; model: LanguageModelV3; stepRecording: StepRecording }
  | { type: "record"; recorder: ReturnType<typeof createRecordingModel> }
  | { type: "real" }
  | { type: "skip" };

function resolveStepModel(
  stepIndex: number,
  realMode: RealMode,
  recordedData: RecordedResponses | null,
  promptHash: string,
  headerHash: string,
  llmConfig: Record<string, unknown>,
  caseId: string,
  transformToolCalls?: MockToolCallTransform,
): StepModelResult {
  // P1-5：回放判定只看 header_hash（工具名集合 + inputSchema 结构）。
  // prompt 文案改了（prompt_text_hash 变）不判死；工具结构真变（header_hash 变）才判死。
  // 老录制无 header_hash 字段 → 回退整 prompt_hash 比对（渐进 rollout，非试点行为不变）。
  const headerOk = (recording: RecordedResponses | null): boolean => {
    if (!recording) return false;
    if (typeof recording.header_hash === "string" && recording.header_hash.length > 0) {
      return recording.header_hash === headerHash;
    }
    return recording.prompt_hash === promptHash;
  };
  switch (realMode) {
    case "force-real":
      return { type: "real" };

    case "force-real-and-record": {
      const recorder = createRecordingModel(llmConfig as any);
      return { type: "record", recorder };
    }

    case "mixed-cache-test": {
      const recording = recordedData;
      if (recording && headerOk(recording) && recording.steps[stepIndex]) {
        const mockResponse = stepRecordingToMockResponse(recording.steps[stepIndex]);
        const mockModel = createMockModel(mockResponse, { transformToolCalls });
        return { type: "mock", model: mockModel, stepRecording: recording.steps[stepIndex] };
      }
      const recorder = createRecordingModel(llmConfig as any);
      return { type: "record", recorder };
    }

    case "only-cached": {
      const recording = recordedData;
      if (recording && headerOk(recording) && recording.steps[stepIndex]) {
        const mockResponse = stepRecordingToMockResponse(recording.steps[stepIndex]);
        const mockModel = createMockModel(mockResponse, { transformToolCalls });
        return { type: "mock", model: mockModel, stepRecording: recording.steps[stepIndex] };
      }
      return { type: "skip" };
    }

    // P0-3：refresh 回放**不比对 hash**——prompt 文案改了也照跑录制，
    // 把"prompt 变了"这件事交给调用方在断言后写回新 hash（0 token）。
    // 无录制则该 step 无从回放 ⇒ 与 only-cached 同样 skip（绝不凭空造 transcript）。
    case "refresh": {
      const recording = recordedData;
      if (recording && recording.steps[stepIndex]) {
        const mockResponse = stepRecordingToMockResponse(recording.steps[stepIndex]);
        const mockModel = createMockModel(mockResponse, { transformToolCalls });
        return { type: "mock", model: mockModel, stepRecording: recording.steps[stepIndex] };
      }
      return { type: "skip" };
    }
  }
}

/**
 * P1-6：strict 抛错回收器工厂。
 *
 * onStepResult 跑在 AI SDK streamText 的 onStepFinish 管线内，回调抛错会被下游
 * 吞掉（实测：warn 能出来，throw 出不来）。回收后由调用方在流收尾处重抛，
 * 保证 fail-loud（直接抛能穿透则 errors 为空，不影响）。
 */
function makeDivergenceChecker(strict: boolean): {
  errors: unknown[];
  check: (
    stepIndex: number,
    roundIndex: number,
    toolResults: ToolResultRecording[],
    recordedRound: { toolResults?: ToolResultRecording[] } | undefined,
  ) => void;
} {
  const errors: unknown[] = [];
  return {
    errors,
    check: (stepIndex, roundIndex, toolResults, recordedRound) => {
      try {
        for (const line of checkReplayDivergence(
          { stepIndex, roundIndex, actual: toolResults, recorded: recordedRound?.toolResults },
          strict,
        )) {
          console.warn(line);
        }
      } catch (err) {
        errors.push(err);
        throw err;
      }
    },
  };
}

/**
 * P1-5：回放后校验 sidecar。只在"回放语义"的模式（mixed/only-cached）且本轮
 * 确实回放过 step 时才跑；sidecar 缺失（非试点）→ 跳过，老行为不变。
 * refresh 负责治愈（断言通过后写回新 sidecar）故跳过；record/force-real 无回放故跳过。
 * 不一致 → 抛 HeaderDriftError（fail-loud，逼人审 diff 后 refresh 或重录）。
 */
async function verifyReplayedHeader(args: {
  caseDir: string;
  caseId: string;
  realMode: RealMode;
  header: CurrentHeader | null;
  replayedSteps: number;
}): Promise<void> {
  const { caseDir, caseId, realMode, header, replayedSteps } = args;
  if (replayedSteps === 0 || !header) return;
  if (realMode !== "mixed-cache-test" && realMode !== "only-cached") return;
  const res = await verifyHeaderSidecars(caseDir, {
    systemPrompt: header.systemPrompt,
    toolSchemas: header.toolSchemas,
  });
  if (res.verified && res.drifts.length > 0) {
    throw new HeaderDriftError(caseId, res.drifts);
  }
}

// ---------------------------------------------------------------------------
// Compute prompt hash for the current agent tools
// ---------------------------------------------------------------------------

export async function computeCurrentPromptHash(
  userId: string,
  dataDir: string,
): Promise<string> {
  return (await computeCurrentHeader(userId, dataDir)).promptHash;
}

/**
 * P1-5：一次算出全部 header（full prompt_hash + header_hash + prompt_text_hash +
 * sidecar 载荷），与生产 run1 同源。computeCurrentPromptHash 改调它（字节一致，
 * guided-learning-hash 双基线不受影响）。
 */
export interface CurrentHeader {
  systemPrompt: string;
  toolSchemas: Array<{ name: string; description: string; inputSchema: unknown }>;
  promptHash: string;
  headerHash: string;
  promptTextHash: string;
}

export async function computeCurrentHeader(
  userId: string,
  dataDir: string,
  options?: { readonly noteTools?: boolean },
): Promise<CurrentHeader> {
  // Phase6：生产 run1 形状（Skill 常开，旧 ON 态装配已删）。
  // run1 工具 = core + activate_skill；学习工具（run2 懒加载）与 batch 句柄（run3）不在 run1。
  // M9：注册序与工具集改由装配表派生（与生产 agent-flow/tools 同源）。
  //
  // M13（集中重录窗口，2026-09-18）：**已摘除 skill-author 过滤门**，基线恢复与生产逐参数同源。
  // 2026-09-20：生产侧的 `requiresSkillAuthoring` 注册门也已删除 ⇒ 本函数与生产再无 opt-in 差异，
  // 显式传 `skillAuthoring` 的写法随之作废（该开关已不存在）。
  // 2026-09-29：生产 run1 接入 L3 自检工具（agent-flow `isRun1 ? {} : undefined`，第 19 参）⇒
  // 本函数必须同样传入，否则"生产 run1 同源"就是一句空话（sidecar 会 silently 不同步生产，
  // 后续对自检工具的改动将逃过漂移守护）。run2 形状（下方）不受影响——生产 run2 有 activeSkill，
  // 本来就不接自检工具。
  const registry = createSkillRegistry();
  for (const entry of SKILL_ASSEMBLY.entries) {
    registry.register(entry.definition);
  }
  const noteTools = options?.noteTools === true
    ? buildCaseNoteTools({
        dataDir,
        dirKey: userId,
        userId,
        mapId: null,
        mapService: new MapService(dataDir),
      })
    : undefined;
  const tools = createAgentTools(
    userId, dataDir,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, // learningModelOverride
    undefined, // selectedNodeId
    {
      registry,
      batchJobDeps: {
        userId, dataDir,
        llmConfig: { protocol: "openai", provider: "hash", model: "hash", api_key: "", base_url: "" },
      },
    },
    true, // skillLearning：run1 清单与工具同源
    undefined, // parentTraceCtx（M7-T0）
    undefined, // sessionId（M7-T1）
    undefined, // pageGenerationStyle（第 17 参）
    undefined, // pageGenerationStyleFallback（第 18 参）
    {}, // selfcheck（第 19 参）：与生产 run1 同源，L3 自检 4 件常驻
    undefined, // htmlObservationTurnStore（第 20 参）
    noteTools, // noteTools（第 21 参）：仅 options.noteTools 用例装配
  );
  const guardConfig = {
    create_node_limit: CREATE_NODE_LIMIT,
    unicode_math_pattern: UNICODE_MATH_PATTERN.source,
    sensitive_keywords: SENSITIVE_KEYWORDS,
  };
  const loopBreakerConfig = {
    maxConsecutiveSameTool: LOOP_BREAKER_CONFIG.maxConsecutiveSameTool,
    maxIdenticalCalls: LOOP_BREAKER_CONFIG.maxIdenticalCalls,
  };
  // 生产 run1 系统拼装（与 agent-flow run1 分支同字节）。
  // S2（T12，2026-09-21）：改调 buildSystemPrompt(emptyCtx, 缺省模式) 再叠 manifest + 协议，
  // 治"裸 BASE"盲区——条件段若搬回 base，此处即能看见（T11 后条件段走 runN，基线看不见它们是
  // 有意的：run1 本来就不含条件段）。emptyCtx 确定性：无选中节点/无 actions/空地图/无画像，
  // 输出零时间戳，可做 hash 基线。
  const emptyCtx: AgentContext = {
    selected_node: null,
    recent_actions: [],
    map_summary: { subjects: [] },
    profile_summary: null,
    plans_summary: [],
    active_page: null,
    // 基线空上下文：无地图身份（V0 形状），哈希基线/全部 sidecar 字节不受影响。
    map_info: null,
  };
  const baseSystem = buildSystemPrompt(emptyCtx);
  const noteRules = noteTools ? `${NOTE_TOOL_PROMPT_RULES}\n\n` : "";
  const systemPrompt = `${baseSystem}\n\n${noteRules}${registry.buildManifestSection()}${SKILL_ACTIVATE_PROTOCOL}${SKILL_ACTIVATE_LEARNING_APPEND}`;
  const toolsRecord = tools as unknown as Record<string, { description?: string; inputSchema?: unknown }>;
  return {
    systemPrompt,
    toolSchemas: buildToolSchemaSidecar(toolsRecord),
    promptHash: computePromptHash(systemPrompt, tools as any, guardConfig, loopBreakerConfig),
    headerHash: computeHeaderHash(toolsRecord),
    promptTextHash: computePromptTextHash(systemPrompt),
  };
}

/**
 * Phase6：生产 run2-learning 形状（learning 激活后）。
 * 系统 = base + learning instructions；工具 = core + 8 学习工具 + 3 bridge + activate_skill。
 * 与 agent-flow run2-learning 装配同形，用于学习装配漂移守护（见 guided-learning-hash.test.ts）。
 */
export async function computeCurrentLearningPromptHash(
  userId: string,
  dataDir: string,
): Promise<string> {
  // M9：与生产 run2-learning 同源（表 loadSkills 全量展开 = 8 学习 + 3 bridge）。
  const registry = createSkillRegistry();
  registry.register(BATCH_SKILL);
  registry.register(LEARNING_SKILL);
  const tools = createAgentTools(
    userId, dataDir,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, // learningModelOverride
    undefined, // selectedNodeId
    {
      registry,
      batchJobDeps: {
        userId, dataDir,
        llmConfig: { protocol: "openai", provider: "hash", model: "hash", api_key: "", base_url: "" },
      },
      loadSkills: ["learning"],
    },
    true, // skillLearning：run1 清单与工具同源
  );
  const guardConfig = {
    create_node_limit: CREATE_NODE_LIMIT,
    unicode_math_pattern: UNICODE_MATH_PATTERN.source,
    sensitive_keywords: SENSITIVE_KEYWORDS,
  };
  const loopBreakerConfig = {
    maxConsecutiveSameTool: LOOP_BREAKER_CONFIG.maxConsecutiveSameTool,
    maxIdenticalCalls: LOOP_BREAKER_CONFIG.maxIdenticalCalls,
  };
  const systemPrompt = buildNextRunSystem(BASE_SYSTEM_PROMPT, [LEARNING_SKILL]);
  return computePromptHash(systemPrompt, tools as any, guardConfig, loopBreakerConfig);
}

// ---------------------------------------------------------------------------
// Save recording data after successful run
// ---------------------------------------------------------------------------

async function trySaveRecording(
  caseDir: string,
  caseDef: CaseDefinition,
  llmConfig: Record<string, unknown>,
  header: CurrentHeader,
  stepRecordings: Map<number, { recorder: ReturnType<typeof createRecordingModel>; userMessage: string; selectedNodeId: string | null }>,
  backgroundRecordings: Map<number, BackgroundModelRecorders>,
  options?: {
    /**
     * refresh 用：保留既有 `llm_model`。refresh 没打真机，不该把 provider 标签写成
     * 当前配置的模型名（不同代理对同一模型的写法不同，如 `meta/muse-spark-…` vs
     * `muse-spark-…`），否则每次 refresh 都产生无意义的元数据改动。
     */
    preserveLlmModel?: string;
  },
): Promise<void> {
  // 注意：这里**不能**在 stepRecordings 为空时提前 return——refresh 模式就是零新录制步、
  // 只更新 hash（steps 从既有录制逐项复用）。"该不该写"由调用点的 shouldPersistRecording 判定。
  const steps: StepRecording[] = [];
  const existingRecording = await loadRecordedResponses(caseDir);
  const backgroundSteps: BackgroundStepRecording[] = [];
  for (let i = 0; i < caseDef.steps.length; i++) {
    const entry = stepRecordings.get(i);
    if (entry) {
      steps.push(buildStepRecording(
        entry.recorder.getRecordedRounds(),
        entry.userMessage,
        entry.selectedNodeId,
      ));
    } else {
      if (existingRecording && existingRecording.steps[i]) {
        steps.push(existingRecording.steps[i]);
      } else {
        steps.push({ user_message: "", selected_node_id: null, rounds: [] });
      }
    }
    const background = backgroundRecordings.get(i);
    if (background) {
      backgroundSteps.push(serializeBackgroundRecorders(background));
    } else if (existingRecording?.background_steps?.[i]) {
      backgroundSteps.push(existingRecording.background_steps[i]);
    } else {
      backgroundSteps.push({ planner: [], subAgent: [], mainAgent: [] });
    }
  }

  await saveRecordedResponses(caseDir, {
    recorded_at: new Date().toISOString(),
    llm_model: options?.preserveLlmModel ?? ((llmConfig.model as string) ?? "unknown"),
    prompt_hash: header.promptHash,
    header_hash: header.headerHash,
    prompt_text_hash: header.promptTextHash,
    steps,
    ...(backgroundRecordings.size > 0 || existingRecording?.background_steps
      ? { background_steps: backgroundSteps }
      : {}),
  });
  // sidecar 与录制同写（record/refresh 皆然）：它们描述的是当前代码，
  // 不是某次运行，回放校验全靠它们。
  await exportHeaderSidecars(caseDir, {
    systemPrompt: header.systemPrompt,
    toolSchemas: header.toolSchemas,
  });
}

// ---------------------------------------------------------------------------
// runCaseStreaming — async generator that yields SSE events in real-time
// ---------------------------------------------------------------------------

export async function* runCaseStreaming(
  caseDir: string,
  options?: RunCaseOptions,
): AsyncGenerator<SSEEvent> {
  // 1. Read case.json
  const casePath = path.join(caseDir, "case.json");
  const caseDef: CaseDefinition = await fse.readJson(casePath);
  if (caseDef.v1_space) {
    throw new Error(
      `用例 ${caseDef.id} 声明了 v1_space，流式 CLI 入口暂不支持 V1 空间，请用 test-real 测试文件运行。`,
    );
  }

  // 2. Determine mode
  const mode = options?.forceMode ?? caseDef.mode;
  const userId = options?.userId ?? caseDef.user_id ?? deriveUserId(caseDef.id);

  // 3. Determine data directory
  const dataRootDir = options?.dataRootDir ?? path.join(process.cwd(), "data-test");
  const caseDataDir = path.join(dataRootDir, caseDef.id);

  await fse.remove(caseDataDir);
  await fse.ensureDir(caseDataDir);

  const dataDir = caseDataDir;
  const ctx = new TestContext(dataDir);
  await ctx.initUser(userId, DEFAULT_SUBJECTS);
  const caseSessionId = await ensureCaseSession(ctx, userId);

  if (caseDef.initial_data && Array.isArray(caseDef.initial_data) && caseDef.initial_data.length > 0) {
    await seedInitialData(dataDir, userId, caseDef.initial_data, caseDir);
  }
  await seedSkillsDir(dataDir, userId, caseDir);

  // Write user config for intro_generation_mode if specified
  const introMode = options?.introGenerationMode ?? caseDef.options?.introGenerationMode;
  // P4: 审核档可按用例覆盖（缺席=auto，老行为不变）。
  const reviewMode = options?.reviewAnimationMode ?? caseDef.options?.reviewAnimationMode ?? "auto";
  // Phase6：旧 guidedLearning 开关已删，恒走 Skill 路（学习工具 run2 懒加载）。
  // B4 Skill 长程接线：默认 true（生产对齐，mock 安全：canned mock 不调 activate_skill，
  // 多一个可用工具不影响回放）。
  const skillBatch = options?.skillBatch ?? true;
  if (introMode) {
    const configService = new (await import("../../services/config-service.js")).ConfigService(dataDir);
    await configService.updateContentGen(userId, {
      intro_generation_mode: introMode,
      review_animation_mode: reviewMode,
      page_generation_style: "diagram",
      self_check_mode: "auto",
      visual_review_mode: options?.visualReviewMode ?? "auto",
      // 视觉审核 E2E：点名用例的真实模型（默认不写 = 自动按名字挑选）。
      // 只在 opt-in 且 real 模式时写，避免改动既有用例的配置形状。
      ...(options?.visualReview === true && mode === "real" ? { visual_review_llm: "real-llm" } : {}),
    });
  }

  const snapshotSteps: RunResultSnapshot["steps"] = [];
  const realMode = options?.realMode ?? "mixed-cache-test";

  // For real mode: compute prompt hash and load recording once
  let promptHash = "";
  let header: CurrentHeader | null = null;
  let recordedData: RecordedResponses | null = null;
  let llmConfig: Record<string, unknown> = {};
  const stepRecordings = new Map<number, { recorder: ReturnType<typeof createRecordingModel>; userMessage: string; selectedNodeId: string | null }>();
  const backgroundRecordings = new Map<number, BackgroundModelRecorders>();
  // P1-5：header 惰性求值——只在 real 路径真正需要时算一次（mock 路径零开销），
  // 后续各使用点拿到的都是非空 CurrentHeader，无需类型断言。
  const getHeader = async (): Promise<CurrentHeader> => {
    if (!header) header = await computeCurrentHeader(userId, dataDir, { noteTools: caseDef.options?.noteTools === true });
    return header;
  };

  if (mode === "real") {
    promptHash = (await getHeader()).promptHash;
    recordedData = await loadRecordedResponses(caseDir);
    const testConfig = await loadTestConfig();
    llmConfig = await resolveLLMConfig(testConfig);

    // In real mode, override the mock-llm config that initUser() wrote.
    // agent-flow.ts reads getEffectiveLLMConfig() from disk (ignoring input.llmConfig),
    // so we must write the real LLM config to disk as the active config.
    const configService = new (await import("../../services/config-service.js")).ConfigService(dataDir);
    const realLlmConfig: Record<string, unknown> = {
      protocol: llmConfig.protocol ?? "anthropic",
      provider: llmConfig.provider ?? "huolilink",
      model: llmConfig.model ?? "GLM-5.1",
      api_key: (llmConfig as any).api_key ?? (llmConfig as any).apiKey ?? "",
      base_url: (llmConfig as any).base_url ?? (llmConfig as any).baseUrl ?? "",
      max_tokens: (llmConfig as any).max_tokens ?? (llmConfig as any).maxTokens,
      proxy_url: (llmConfig as any).proxy_url ?? (llmConfig as any).proxyUrl,
      openai_store: (llmConfig as any).openai_store ?? (llmConfig as any).openaiStore,
      // 视觉能力声明必须透传：critic 只认 `vision === true`（declaresVision），
      // 漏掉它 ⇒ 即使模型真支持图片也会被判 critic-unavailable。
      vision: (llmConfig as any).vision ?? (llmConfig as any).Vision ?? false,
    };
    await configService.addLLMConfig(userId, "real-llm", realLlmConfig as any);
    await configService.setActiveLLM(userId, "real-llm");
  }

  // 视觉审核 E2E 接线（`visualReview: true` 才组装；默认关闭 = 零行为变化）。
  // 开关打开 ≠ 回路会跑：生产里钩子由路由组装，runner 不传 `visualReview`
  // 的话 agent-flow 的 S4.1 块永远跳过——再多的 auto 也只是纸面配置。
  // 这里镜像生产路由（chat-send-routes buildVisualReviewHookFor）：传本次 LLM 配置，
  // 允许审核后自动修复 + 复验（方案一）。
  const visualReviewMode = options?.visualReviewMode ?? "auto";
  let visualReviewHook: VisualReviewHook | undefined;
  if (options?.visualReview === true) {
    const { buildVisualReviewHook } = await import("../../agents/visual-review/pipeline/build-hook.js");
    const hookConfigService = new (await import("../../services/config-service.js")).ConfigService(dataDir);
    visualReviewHook = await buildVisualReviewHook({
      userId,
      dataDir,
      configService: hookConfigService,
      fixLlmConfig: buildSubAgentLlmConfig(llmConfig),
    });
  }
  const visualReviewInput = visualReviewHook !== undefined ? { visualReview: visualReviewHook, visualReviewMode } : {};

  // 4. Execute each step, streaming events
  // P1-5：记录回放过的 step 数，供收尾的 sidecar 校验（只校验回放过的轮次）。
  // P1-6：divergence 回收器（strict 抛错被 SDK 吞时收尾重抛）。
  let replayedSteps = 0;
  const divergenceCheck = makeDivergenceChecker(options?.strictToolResults ?? false);
  for (let i = 0; i < caseDef.steps.length; i++) {
    const step = caseDef.steps[i];
    const stepEvents: SSEEvent[] = [];
    const stepNoteTools = caseDef.options?.noteTools === true
      ? buildCaseNoteTools({
          dataDir,
          dirKey: userId,
          userId,
          mapId: null,
          mapService: ctx.mapService,
          sessionId: caseSessionId,
        })
      : undefined;
    const onToolExecuted = options?.onToolExecuted
      ? (info: ToolExecutedInfo) => options.onToolExecuted!(info, {
          stepIndex: i, userId, dataDir, caseId: caseDef.id,
        })
      : undefined;

    if (mode === "real") {
      const replayTransform = caseDef.options?.sharedMapService
        ? createBatchIdReplayTransform(dataDir, userId)
        : undefined;
      const stepModel = resolveStepModel(i, realMode, recordedData, promptHash, (await getHeader()).headerHash, llmConfig, caseDef.id, replayTransform);

      if (stepModel.type === "skip") {
        throw new SkipCaseError(caseDef.id);
      }
      if (stepModel.type === "mock") replayedSteps++;

      const stepSkillBatch = stepModel.type === "mock"
        ? withBackgroundModelOverrides(skillBatch, createBackgroundReplayOverrides(recordedData?.background_steps?.[i], replayTransform))
        : stepModel.type === "record"
          ? (() => {
              const background = createBackgroundModelRecorders(llmConfig);
              backgroundRecordings.set(i, background.recorders);
              return withBackgroundModelOverrides(skillBatch, background.overrides);
            })()
          : skillBatch;

      let generator: AsyncGenerator<SSEEvent>;

      if (stepModel.type === "mock") {
        // modelOverride handles the outer LLM; introModelOverride handles
        // internal LLM calls in tools (plan_intro_page, generate_viz).
        // quizEvalModelOverride handles evaluate_quiz_answers internal LLM call.
        // When replaying, all overrides use the same mock model, so internal
        // calls are also replayed from the recording (0 tokens, instant).
        generator = executeAgentFlow({
          userId,
          userMessage: step.user_message,
          selectedNodeId: step.selected_node_id ?? null,
          ...(step.selection_contexts ? { selectionContexts: step.selection_contexts } : {}),
          ...(step.current_context ? { currentContext: { note: step.current_context.note ?? null, page: step.current_context.page ?? null, exam: step.current_context.exam ?? null } } : {}),
          dataDir,
          llmConfig: VALID_LLM_CONFIG,
          modelOverride: stepModel.model as any,
          introModelOverride: stepModel.model as any,
          quizEvalModelOverride: stepModel.model as any,
          reviewModelOverride: stepModel.model as any,
          introGenerationMode: introMode,
          reviewAnimationMode: reviewMode,
          skillBatch: stepSkillBatch,
          ...(caseDef.options?.sharedMapService ? { mapService: ctx.mapService } : {}),
          ...(stepNoteTools ? { noteTools: stepNoteTools } : {}),
        ...(onToolExecuted ? { onToolExecuted } : {}),
          ...visualReviewInput,
          onStepResult: ({ roundIndex, toolResults }) => {
            // P1-6：回放 divergence 契约（strict 下不一致即抛进回收器，
            // 流收尾处重抛；非 strict 保持老行为只 warn）。
            divergenceCheck.check(
              i, roundIndex, toolResults,
              stepModel.stepRecording.rounds[roundIndex],
            );
          },
        });
      } else if (stepModel.type === "record") {
        stepRecordings.set(i, {
          recorder: stepModel.recorder,
          userMessage: step.user_message,
          selectedNodeId: step.selected_node_id ?? null,
          ...(step.current_context ? { currentContext: { note: step.current_context.note ?? null, page: step.current_context.page ?? null, exam: step.current_context.exam ?? null } } : {}),
        });
        // introModelOverride and quizEvalModelOverride use the same recording model,
        // so internal LLM calls in tools (plan_intro_page, generate_viz,
        // evaluate_quiz_answers) are also recorded alongside the outer agent rounds.
        generator = executeAgentFlow({
          userId,
          userMessage: step.user_message,
          selectedNodeId: step.selected_node_id ?? null,
          ...(step.selection_contexts ? { selectionContexts: step.selection_contexts } : {}),
          ...(step.current_context ? { currentContext: { note: step.current_context.note ?? null, page: step.current_context.page ?? null, exam: step.current_context.exam ?? null } } : {}),
          dataDir,
          llmConfig: llmConfig as any,
          modelOverride: stepModel.recorder.model,
          introModelOverride: stepModel.recorder.model,
          quizEvalModelOverride: stepModel.recorder.model,
          reviewModelOverride: stepModel.recorder.model,
          introGenerationMode: introMode,
          reviewAnimationMode: reviewMode,
          skillBatch: stepSkillBatch,
          ...(caseDef.options?.sharedMapService ? { mapService: ctx.mapService } : {}),
          ...(stepNoteTools ? { noteTools: stepNoteTools } : {}),
        ...(onToolExecuted ? { onToolExecuted } : {}),
          ...visualReviewInput,
          onStepResult: ({ roundIndex, toolResults }) => {
            stepModel.recorder.addToolResults(roundIndex, toolResults);
          },
        });
      } else {
        // force-real: no modelOverride — all LLM calls use the real model via llmConfig
        generator = executeAgentFlow({
          userId,
          userMessage: step.user_message,
          selectedNodeId: step.selected_node_id ?? null,
          ...(step.selection_contexts ? { selectionContexts: step.selection_contexts } : {}),
          ...(step.current_context ? { currentContext: { note: step.current_context.note ?? null, page: step.current_context.page ?? null, exam: step.current_context.exam ?? null } } : {}),
          dataDir,
          llmConfig: llmConfig as any,
          introGenerationMode: introMode,
          reviewAnimationMode: reviewMode,
          skillBatch: stepSkillBatch,
          ...(caseDef.options?.sharedMapService ? { mapService: ctx.mapService } : {}),
          ...(stepNoteTools ? { noteTools: stepNoteTools } : {}),
        ...(onToolExecuted ? { onToolExecuted } : {}),
          ...visualReviewInput,
        });
      }

      for await (const event of generator) {
        stepEvents.push(event);
        yield event;
      }
    } else {
      // Mock mode
      const mockResponse = caseDef.mock_responses?.[i] ?? { text: "" };
      const model = createMockModel(mockResponse);
      // Create a separate mock model for internal tool LLM calls
      // (plan_intro_page, evaluate_quiz_answers)
      // so internal generateText calls don't consume the outer model's round counter.
      // In single-file intro mode, the mock returns plan text for parseVisualizationsFromPlan.
      // In other modes, it returns empty text.
      const introMock = createMockModel(
        introMode === "single-file"
          ? { text: "## 页面结构\n\n1. 介绍段落\n2. 可视化：光源动画\n3. 可视化：光线动画\n\n## 可视化需求\n\n- 光源动画：展示光源的类型\n- 光线动画：展示光的直线传播" }
          : { text: "" }
      );
      // Quiz evaluation needs a mock that returns valid JSON —
      // the evaluation tool now errors out on non-JSON responses
      // instead of falling back to "mark all correct".
      const quizEvalMock = createMockModel({
        text: JSON.stringify({
          score: 100,
          summary: "全部正确！",
          correct_ratio: "2/2",
          question_results: [
            { question_ref: "Q1", user_answer: "B", is_correct: true, correct_answer: "B", analysis: "正确", concepts: ["测试概念"], partial_score: 1, correct_count: 1, wrong_count: 0 },
            { question_ref: "Q2", user_answer: "5/6", is_correct: true, correct_answer: "5/6", analysis: "正确", concepts: ["测试概念"], partial_score: 1, correct_count: 1, wrong_count: 0 },
          ],
          weak_points: [],
          strong_points: [{ concept: "测试概念", description: "掌握良好", question_refs: ["Q1", "Q2"] }],
          mastery_concepts: [{ concept: "测试概念", status: "mastered", note: null, last_assessed_at: new Date().toISOString(), source_exam_node: "test" }],
          mastery_text: "掌握了测试概念",
        }),
      });
      const generator = executeAgentFlow({
        userId,
        userMessage: step.user_message,
        selectedNodeId: step.selected_node_id ?? null,
        ...(step.selection_contexts ? { selectionContexts: step.selection_contexts } : {}),
        dataDir,
        llmConfig: VALID_LLM_CONFIG,
        modelOverride: model as any,
        introModelOverride: introMock as any,
        quizEvalModelOverride: quizEvalMock as any,
        introGenerationMode: introMode,
        reviewAnimationMode: reviewMode,
        skillBatch,
        ...(caseDef.options?.sharedMapService ? { mapService: ctx.mapService } : {}),
        ...(stepNoteTools ? { noteTools: stepNoteTools } : {}),
        ...(onToolExecuted ? { onToolExecuted } : {}),
        ...visualReviewInput,
      });
      for await (const event of generator) {
        stepEvents.push(event);
        yield event;
      }
    }

    // Build snapshot for this step
    const toolCallResults = stepEvents
      .filter(e => e.type === "tool_call_end")
      .map(e => {
        const r = (e as any).result;
        return { tool_name: r?.tool_name ?? "unknown", args: r?.args ?? {}, result: r?.result ?? "unknown" };
      });
    const fullText = stepEvents
      .filter(e => e.type === "text")
      .map(e => (e as any).content ?? "")
      .join("");

    snapshotSteps.push({
      user_message: step.user_message,
      sse_events: stepEvents.map(e => e.type),
      tool_calls: toolCallResults,
      ai_text: fullText,
    });

    // Yield step boundary between steps (not after the last)
    if (i < caseDef.steps.length - 1) {
      yield { type: "step_boundary", step_index: i + 1 } as unknown as SSEEvent;
    }
  }

  // 5. Save recording if any step used recording model.
  // P0-1/P0-3：mixed 回到只读语义（失配打真机但不写盘）；refresh 即使 0 个新 recorder
  // 也要写回新 hash——写盘许可统一由 shouldPersistRecording 判定。
  // 说明：本流式入口（cli.ts 手动跑用）没有"断言后回调"通道，故 deferSave 只认显式传参；
  // 测试文件走 runCase（下方），refresh 在那里默认推迟到断言通过后。
  // P1-6：strict 分歧收尾重抛（onStepResult 的抛错可能被 SDK 管线吞掉）。
  if (divergenceCheck.errors.length > 0) throw divergenceCheck.errors[0];
  const currentHeader = mode === "real" ? await getHeader() : null;
  const canPersist = mode === "real" && shouldPersistRecording({
    realMode,
    recordedSteps: stepRecordings.size,
    existingSteps: recordedData?.steps?.length ?? 0,
  });
  // P1-5：回放后校验 sidecar（只在回放语义模式 + 确实回放过 + 有 sidecar 时）。
  // refresh 负责治愈（写回）故跳过；record/force-real 无回放故跳过。
  await verifyReplayedHeader({
    caseDir, caseId: caseDef.id, realMode,
    header: currentHeader, replayedSteps,
  });
  if (canPersist && !options?.deferSave && currentHeader) {
    // refresh：保留既有 llm_model（与 runCase 的 doSaveRecording 同规则）。
    const preserveLlmModel = realMode === "refresh" ? recordedData?.llm_model : undefined;
    await trySaveRecording(caseDir, caseDef, llmConfig, currentHeader, stepRecordings, backgroundRecordings, { preserveLlmModel });
  }
  if (shouldWarnNoWrite(mode, stepRecordings.size, canPersist)) {
    console.warn(noWriteWarning(caseDef.id, realMode));
  }

  // 6. Write run-result.json and yield test-result event
  const snapshot: RunResultSnapshot = {
    case_id: caseDef.id,
    user_id: userId,
    mode,
    ran_at: new Date().toISOString(),
    steps: snapshotSteps,
  };
  await fse.writeJson(path.join(dataDir, "run-result.json"), snapshot, { spaces: 2 });

  yield { type: "test-result", ...snapshot } as unknown as SSEEvent;
}

// ---------------------------------------------------------------------------
// runCase — collects all events and returns a CaseResult
// ---------------------------------------------------------------------------

export async function runCase(
  caseDir: string,
  options?: RunCaseOptions,
): Promise<CaseResult> {
  // 1. Read case.json
  const casePath = path.join(caseDir, "case.json");
  const caseDef: CaseDefinition = await fse.readJson(casePath);

  // 2. Determine mode
  const mode = options?.forceMode ?? caseDef.mode;
  const userId = options?.userId ?? caseDef.user_id ?? deriveUserId(caseDef.id);

  // 3. Determine data directory
  const dataRootDir = options?.dataRootDir ?? path.join(process.cwd(), "data-test");
  const caseDataDir = path.join(dataRootDir, caseDef.id);

  // Ensure clean case data directory
  await fse.remove(caseDataDir);
  await fse.ensureDir(caseDataDir);

  // V1 多图空间（P0-1）：无 v1_space 声明时走 V0 老路径，行为零变化。
  const v1Seed = caseDef.v1_space?.seed ?? null;
  if (v1Seed !== null && v1Seed !== "two-maps" && v1Seed !== "two-maps-move" && v1Seed !== "two-maps-crash" && v1Seed !== "migrated-v0" && v1Seed !== "zip-import" && v1Seed !== "legacy-import" && v1Seed !== "perf-split") {
    throw new Error(
      `用例 ${caseDef.id} 的 v1_space.seed 不支持：${JSON.stringify(v1Seed)}（目前仅支持 "two-maps" / "two-maps-move" / "two-maps-crash" / "migrated-v0" / "zip-import" / "legacy-import" / "perf-split"）`,
    );
  }
  if (v1Seed !== null && mode !== "real") {
    throw new Error(`用例 ${caseDef.id} 声明了 v1_space，只能以 real 模式运行（mock 模式暂不支持 V1 空间）`);
  }
  if (v1Seed !== null && caseDef.initial_data && caseDef.initial_data.length > 0) {
    throw new Error(`用例 ${caseDef.id} 声明了 v1_space，initial_data 暂不支持（V1 种子自带数据）`);
  }

  const dataDir = caseDataDir;
  const ctx = new TestContext(dataDir);
  let v1: V1CaseSpace | null = null;
  let caseSessionId: string | undefined;
  if (v1Seed === null) {
    await ctx.initUser(userId, DEFAULT_SUBJECTS);
    caseSessionId = await ensureCaseSession(ctx, userId);

    if (caseDef.initial_data && Array.isArray(caseDef.initial_data) && caseDef.initial_data.length > 0) {
      await seedInitialData(dataDir, userId, caseDef.initial_data, caseDir);
    }
    await seedSkillsDir(dataDir, userId, caseDir);
  } else {
    const { createTwoMapsV1, createTwoMapsMove, createTwoMapsCrash, createMigratedV0, createZipImport, createLegacyImport, createPerfSplit } = await import("../_fixtures/multi-map/fixtures.js");
    const { resolveDataSpace, resolveLayout } = await import("../../services/knowledge-maps/paths.js");
    if (v1Seed === "two-maps-move") {
      await createTwoMapsMove(caseDataDir, userId);
    } else if (v1Seed === "two-maps-crash") {
      await createTwoMapsCrash(caseDataDir, userId);
    } else if (v1Seed === "migrated-v0") {
      await createMigratedV0(caseDataDir, userId);
    } else if (v1Seed === "zip-import") {
      await createZipImport(caseDataDir, userId);
    } else if (v1Seed === "legacy-import") {
      await createLegacyImport(caseDataDir, userId);
    } else if (v1Seed === "perf-split") {
      await createPerfSplit(caseDataDir, userId);
    } else {
      await createTwoMapsV1(caseDataDir, userId);
    }
    const space = resolveDataSpace(resolveLayout(caseDataDir), userId);
    v1 = { spaceRoot: space.spaceRoot, mapsDir: space.mapsDir, mapCtx: new TestContext(space.mapsDir) };
    // 技能种子进共享设置（agent 经 sharedSettingsScopeFor 读这里，不是读某张图）。
    await seedSkillsDir(space.spaceRoot, "settings", caseDir);
    // 各 step 的会话在循环内按 map_id 确保（会话按图隔离）。
  }

  // Write user config for intro_generation_mode if specified
  const introMode = options?.introGenerationMode ?? caseDef.options?.introGenerationMode;
  // P4: 审核档可按用例覆盖（缺席=auto，老行为不变）。
  const reviewMode = options?.reviewAnimationMode ?? caseDef.options?.reviewAnimationMode ?? "auto";
  // Phase6：旧 guidedLearning 开关已删，恒走 Skill 路（学习工具 run2 懒加载）。
  // B4 Skill 长程接线：默认 true（生产对齐，mock 安全：canned mock 不调 activate_skill，
  // 多一个可用工具不影响回放）。
  const skillBatch = options?.skillBatch ?? true;
  if (introMode) {
    const configService = new (await import("../../services/config-service.js")).ConfigService(
      v1 ? v1.spaceRoot : dataDir,
    );
    // V1：内容生成配置同样归共享设置（与 agent-flow 的 sharedScope 对齐）。
    await configService.updateContentGen(v1 ? "settings" : userId, {
      intro_generation_mode: introMode,
      review_animation_mode: reviewMode,
      page_generation_style: "diagram",
      self_check_mode: "auto",
      visual_review_mode: options?.visualReviewMode ?? "auto",
      // 视觉审核 E2E：点名用例的真实模型（默认不写 = 自动按名字挑选）。
      // 只在 opt-in 且 real 模式时写，避免改动既有用例的配置形状。
      ...(options?.visualReview === true && mode === "real" ? { visual_review_llm: "real-llm" } : {}),
    });
  }

  const results: StepResult[] = [];
  const snapshotSteps: RunResultSnapshot["steps"] = [];
  const realMode = options?.realMode ?? "mixed-cache-test";

  // For real mode: compute prompt hash and load recording once
  let promptHash = "";
  let header: CurrentHeader | null = null;
  let recordedData: RecordedResponses | null = null;
  let llmConfig: Record<string, unknown> = {};
  const stepRecordings = new Map<number, { recorder: ReturnType<typeof createRecordingModel>; userMessage: string; selectedNodeId: string | null }>();
  const backgroundRecordings = new Map<number, BackgroundModelRecorders>();
  // P1-5：header 惰性求值——只在 real 路径真正需要时算一次（mock 路径零开销），
  // 后续各使用点拿到的都是非空 CurrentHeader，无需类型断言。
  const getHeader = async (): Promise<CurrentHeader> => {
    if (!header) header = await computeCurrentHeader(userId, dataDir, { noteTools: caseDef.options?.noteTools === true });
    return header;
  };

  if (mode === "real") {
    promptHash = (await getHeader()).promptHash;
    recordedData = await loadRecordedResponses(caseDir);
    const testConfig = await loadTestConfig();
    llmConfig = await resolveLLMConfig(testConfig);

    // In real mode, override the mock-llm config that initUser() wrote.
    // agent-flow.ts reads getEffectiveLLMConfig() from disk (ignoring input.llmConfig),
    // so we must write the real LLM config to disk as the active config.
    // V1：写进共享设置（V1 种子已带一个 fixture default，real-llm 另加并激活）。
    const configService = new (await import("../../services/config-service.js")).ConfigService(
      v1 ? v1.spaceRoot : dataDir,
    );
    const configDirKey = v1 ? "settings" : userId;
    const realLlmConfig: Record<string, unknown> = {
      protocol: llmConfig.protocol ?? "anthropic",
      provider: llmConfig.provider ?? "huolilink",
      model: llmConfig.model ?? "GLM-5.1",
      api_key: (llmConfig as any).api_key ?? (llmConfig as any).apiKey ?? "",
      base_url: (llmConfig as any).base_url ?? (llmConfig as any).baseUrl ?? "",
      max_tokens: (llmConfig as any).max_tokens ?? (llmConfig as any).maxTokens,
      proxy_url: (llmConfig as any).proxy_url ?? (llmConfig as any).proxyUrl,
      openai_store: (llmConfig as any).openai_store ?? (llmConfig as any).openaiStore,
      // 视觉能力声明必须透传：critic 只认 `vision === true`（declaresVision），
      // 漏掉它 ⇒ 即使模型真支持图片也会被判 critic-unavailable。
      vision: (llmConfig as any).vision ?? (llmConfig as any).Vision ?? false,
    };
    await configService.addLLMConfig(configDirKey, "real-llm", realLlmConfig as any);
    await configService.setActiveLLM(configDirKey, "real-llm");
  }

  // 视觉审核 E2E 接线（同上，runCase 入口的另一份；保持两份行为一致）。
  const visualReviewMode = options?.visualReviewMode ?? "auto";
  let visualReviewHook: VisualReviewHook | undefined;
  if (options?.visualReview === true) {
    const { buildVisualReviewHook } = await import("../../agents/visual-review/pipeline/build-hook.js");
    const hookConfigService = new (await import("../../services/config-service.js")).ConfigService(
      v1 ? v1.spaceRoot : dataDir,
    );
    visualReviewHook = await buildVisualReviewHook({
      userId: v1 ? "settings" : userId,
      dataDir: v1 ? v1.spaceRoot : dataDir,
      configService: hookConfigService,
      fixLlmConfig: buildSubAgentLlmConfig(llmConfig),
    });
  }
  const visualReviewInput = visualReviewHook !== undefined ? { visualReview: visualReviewHook, visualReviewMode } : {};

  // 4. Execute each step
  // P1-5：记录回放过的 step 数，供收尾的 sidecar 校验。
  // P1-6：divergence 回收器（strict 抛错被 SDK 吞时收尾重抛）。
  let replayedSteps = 0;
  const divergenceCheck = makeDivergenceChecker(options?.strictToolResults ?? false);
  for (let i = 0; i < caseDef.steps.length; i++) {
    const step = caseDef.steps[i];

    // V1：按 step 切图作用域（dataDir=<space>/maps、目录键=mapId，与生产 request-scope 同形）。
    // map_id 允许 "@显示名" 别名：接入类种子 id 随机，名固定，按清单解析（必须唯一）。
    const stepDataDir = v1 ? v1.mapsDir : dataDir;
    let stepUserId = v1 ? (step.map_id ?? null) : userId;
    if (v1 && stepUserId !== null && stepUserId.startsWith("@")) {
      stepUserId = await resolveMapAliasByName(v1.spaceRoot, caseDef.id, i, stepUserId.slice(1));
    }
    if (stepUserId === null) {
      throw new Error(`用例 ${caseDef.id} step[${i}] 缺少 map_id（v1_space 用例每 step 必填）`);
    }

    let events: SSEEvent[];
    let stepSessionId = caseSessionId;
    if (v1) stepSessionId = await ensureCaseSession(v1.mapCtx, stepUserId);
    const stepNoteTools = caseDef.options?.noteTools === true
      ? buildCaseNoteTools({
          dataDir: stepDataDir,
          dirKey: stepUserId,
          userId,
          mapId: v1 ? stepUserId : null,
          mapService: v1 ? v1.mapCtx.mapService : ctx.mapService,
          sessionId: stepSessionId,
        })
      : undefined;
    const onToolExecuted = options?.onToolExecuted
      ? (info: ToolExecutedInfo) => options.onToolExecuted!(info, {
          stepIndex: i, userId: stepUserId, dataDir: stepDataDir, caseId: caseDef.id,
        })
      : undefined;

    if (mode === "real") {
      // V1：会话按图隔离，每 step 进自己的图确保活跃会话。
      const replayTransform = caseDef.options?.sharedMapService
        ? createBatchIdReplayTransform(stepDataDir, stepUserId)
        : undefined;
      const stepModel = resolveStepModel(i, realMode, recordedData, promptHash, (await getHeader()).headerHash, llmConfig, caseDef.id, replayTransform);

      if (stepModel.type === "skip") {
        throw new SkipCaseError(caseDef.id);
      }
      if (stepModel.type === "mock") replayedSteps++;

      const stepSkillBatch = stepModel.type === "mock"
        ? withBackgroundModelOverrides(skillBatch, createBackgroundReplayOverrides(recordedData?.background_steps?.[i], replayTransform))
        : stepModel.type === "record"
          ? (() => {
              const background = createBackgroundModelRecorders(llmConfig);
              backgroundRecordings.set(i, background.recorders);
              return withBackgroundModelOverrides(skillBatch, background.overrides);
            })()
          : skillBatch;

      if (stepModel.type === "mock") {
        // modelOverride handles the outer LLM; introModelOverride handles
        // internal LLM calls in tools (replayed from recording, 0 tokens).
        // quizEvalModelOverride handles evaluate_quiz_answers internal LLM call.
        const generator = executeAgentFlow({
          userId: stepUserId,
          userMessage: step.user_message,
          selectedNodeId: step.selected_node_id ?? null,
          ...(step.selection_contexts ? { selectionContexts: step.selection_contexts } : {}),
          ...(step.current_context ? { currentContext: { note: step.current_context.note ?? null, page: step.current_context.page ?? null, exam: step.current_context.exam ?? null } } : {}),
          dataDir: stepDataDir,
          llmConfig: VALID_LLM_CONFIG,
          modelOverride: stepModel.model as any,
          introModelOverride: stepModel.model as any,
          quizEvalModelOverride: stepModel.model as any,
          introGenerationMode: introMode,
          reviewAnimationMode: reviewMode,
          skillBatch: stepSkillBatch,
          ...(caseDef.options?.sharedMapService ? { mapService: v1 ? v1.mapCtx.mapService : ctx.mapService } : {}),
          ...(stepNoteTools ? { noteTools: stepNoteTools } : {}),
        ...(onToolExecuted ? { onToolExecuted } : {}),
          ...visualReviewInput,
          onStepResult: ({ roundIndex, toolResults }) => {
            // P1-6：回放 divergence 契约（同流式路径；strict 下不一致即抛）。
            divergenceCheck.check(
              i, roundIndex, toolResults,
              stepModel.stepRecording.rounds[roundIndex],
            );
          },
        });
        events = await collectEventsWithHook(generator, options?.onEvent, {
        stepIndex: i, userId: stepUserId, dataDir: stepDataDir, caseId: caseDef.id,
      });
      } else if (stepModel.type === "record") {
        stepRecordings.set(i, {
          recorder: stepModel.recorder,
          userMessage: step.user_message,
          selectedNodeId: step.selected_node_id ?? null,
          ...(step.current_context ? { currentContext: { note: step.current_context.note ?? null, page: step.current_context.page ?? null, exam: step.current_context.exam ?? null } } : {}),
        });
        // introModelOverride and quizEvalModelOverride use the same recording model
        const generator = executeAgentFlow({
          userId: stepUserId,
          userMessage: step.user_message,
          selectedNodeId: step.selected_node_id ?? null,
          ...(step.selection_contexts ? { selectionContexts: step.selection_contexts } : {}),
          ...(step.current_context ? { currentContext: { note: step.current_context.note ?? null, page: step.current_context.page ?? null, exam: step.current_context.exam ?? null } } : {}),
          dataDir: stepDataDir,
          llmConfig: llmConfig as any,
          modelOverride: stepModel.recorder.model,
          introModelOverride: stepModel.recorder.model,
          quizEvalModelOverride: stepModel.recorder.model,
          introGenerationMode: introMode,
          reviewAnimationMode: reviewMode,
          skillBatch: stepSkillBatch,
          ...(caseDef.options?.sharedMapService ? { mapService: v1 ? v1.mapCtx.mapService : ctx.mapService } : {}),
          ...(stepNoteTools ? { noteTools: stepNoteTools } : {}),
        ...(onToolExecuted ? { onToolExecuted } : {}),
          ...visualReviewInput,
          onStepResult: ({ roundIndex, toolResults }) => {
            stepModel.recorder.addToolResults(roundIndex, toolResults);
          },
        });
        events = await collectEventsWithHook(generator, options?.onEvent, {
          stepIndex: i, userId: stepUserId, dataDir: stepDataDir, caseId: caseDef.id,
        });
      } else {
        // force-real: no modelOverride — all LLM calls use the real model via llmConfig
        const generator = executeAgentFlow({
          userId: stepUserId,
          userMessage: step.user_message,
          selectedNodeId: step.selected_node_id ?? null,
          ...(step.selection_contexts ? { selectionContexts: step.selection_contexts } : {}),
          ...(step.current_context ? { currentContext: { note: step.current_context.note ?? null, page: step.current_context.page ?? null, exam: step.current_context.exam ?? null } } : {}),
          dataDir: stepDataDir,
          llmConfig: llmConfig as any,
          introGenerationMode: introMode,
          reviewAnimationMode: reviewMode,
          skillBatch: stepSkillBatch,
          ...(caseDef.options?.sharedMapService ? { mapService: v1 ? v1.mapCtx.mapService : ctx.mapService } : {}),
          ...(stepNoteTools ? { noteTools: stepNoteTools } : {}),
        ...(onToolExecuted ? { onToolExecuted } : {}),
          ...visualReviewInput,
        });
        events = await collectEventsWithHook(generator, options?.onEvent, {
          stepIndex: i, userId: stepUserId, dataDir: stepDataDir, caseId: caseDef.id,
        });
      }
    } else {
      // Mock mode
      const mockResponse = caseDef.mock_responses?.[i] ?? { text: "" };
      const model = createMockModel(mockResponse);
      // Create a separate mock model for internal tool LLM calls
      // (plan_intro_page, evaluate_quiz_answers)
      // so internal generateText calls don't consume the outer model's round counter.
      // In single-file intro mode, the mock returns plan text for parseVisualizationsFromPlan.
      // In other modes, it returns empty text.
      const introMock = createMockModel(
        introMode === "single-file"
          ? { text: "## 页面结构\n\n1. 介绍段落\n2. 可视化：动画\n\n## 可视化需求\n\n- 动画：展示概念" }
          : { text: "" }
      );
      // Quiz evaluation needs a mock that returns valid JSON —
      // the evaluation tool now errors out on non-JSON responses.
      const quizEvalMock = createMockModel({
        text: JSON.stringify({
          score: 100,
          summary: "全部正确！",
          correct_ratio: "2/2",
          question_results: [
            { question_ref: "Q1", user_answer: "B", is_correct: true, correct_answer: "B", analysis: "正确", concepts: ["测试概念"], partial_score: 1, correct_count: 1, wrong_count: 0 },
            { question_ref: "Q2", user_answer: "5/6", is_correct: true, correct_answer: "5/6", analysis: "正确", concepts: ["测试概念"], partial_score: 1, correct_count: 1, wrong_count: 0 },
          ],
          weak_points: [],
          strong_points: [{ concept: "测试概念", description: "掌握良好", question_refs: ["Q1", "Q2"] }],
          mastery_concepts: [{ concept: "测试概念", status: "mastered", note: null, last_assessed_at: new Date().toISOString(), source_exam_node: "test" }],
          mastery_text: "掌握了测试概念",
        }),
      });

      const generator = executeAgentFlow({
        userId: stepUserId,
        userMessage: step.user_message,
        selectedNodeId: step.selected_node_id ?? null,
        ...(step.selection_contexts ? { selectionContexts: step.selection_contexts } : {}),
        dataDir: stepDataDir,
        llmConfig: VALID_LLM_CONFIG,
        modelOverride: model as any,
        introModelOverride: introMock as any,
        quizEvalModelOverride: quizEvalMock as any,
        introGenerationMode: introMode,
        reviewAnimationMode: reviewMode,
        skillBatch,
        ...(caseDef.options?.sharedMapService ? { mapService: v1 ? v1.mapCtx.mapService : ctx.mapService } : {}),
        ...(stepNoteTools ? { noteTools: stepNoteTools } : {}),
        ...(onToolExecuted ? { onToolExecuted } : {}),
        ...visualReviewInput,
      });
      events = await collectEventsWithHook(generator, options?.onEvent, {
        stepIndex: i, userId: stepUserId, dataDir: stepDataDir, caseId: caseDef.id,
      });
    }

    // Extract tool calls and text from events
    const toolCallResults = events
      .filter(e => e.type === "tool_call_end")
      .map(e => {
        const r = (e as any).result;
        return {
          tool_name: r?.tool_name ?? "unknown",
          args: r?.args ?? {},
          result: r?.result ?? "unknown",
          // display 是工具给人的可读文案（含"未收录/无已登记前置"等判据文本）。
          // 用例需要据此区分"工具成功但无前置"与"工具报错"，故一并透出。
          display: typeof r?.display === "string" ? r.display : "",
        };
      });

    const fullText = events
      .filter(e => e.type === "text")
      .map(e => (e as any).content ?? "")
      .join("");

    results.push({
      sseEvents: events,
      userMessage: step.user_message,
      toolCalls: toolCallResults,
      aiText: fullText,
    });

    snapshotSteps.push({
      user_message: step.user_message,
      sse_events: events.map(e => e.type),
      tool_calls: toolCallResults,
      ai_text: fullText,
    });
  }

  // 5. Save recording if any step used recording model.
  // 写盘许可由 shouldPersistRecording 统一判定（record 需新 rounds；refresh 需既有录制）。
  // P0-2：refresh 恒推迟写盘（安全默认）——未迁移到 runRealCaseAndSaveOnPass 的用例不会在
  // 断言前把新 hash 写进去（宁可这轮不刷，也不给失配录制"发合格证"）；其余模式只认显式 deferSave。
  // P1-6：strict 分歧收尾重抛（onStepResult 的抛错可能被 SDK 管线吞掉）。
  if (divergenceCheck.errors.length > 0) throw divergenceCheck.errors[0];
  const effectiveDeferSave = options?.deferSave ?? (mode === "real" && realMode === "refresh");
  const currentHeader = mode === "real" ? await getHeader() : null;
  const canPersist = mode === "real" && shouldPersistRecording({
    realMode,
    recordedSteps: stepRecordings.size,
    existingSteps: recordedData?.steps?.length ?? 0,
  });
  // P1-5：回放后校验 sidecar（只在回放语义模式 + 确实回放过 + 有 sidecar 时）。
  // refresh 负责治愈（写回）故跳过；record/force-real 无回放故跳过。
  await verifyReplayedHeader({
    caseDir, caseId: caseDef.id, realMode,
    header: currentHeader, replayedSteps,
  });
  const doSaveRecording = async (): Promise<void> => {
    if (canPersist && currentHeader) {
      // refresh：保留既有 llm_model（没打真机，不改 provider 标签）。
      const preserveLlmModel = realMode === "refresh" ? recordedData?.llm_model : undefined;
      await trySaveRecording(caseDir, caseDef, llmConfig, currentHeader, stepRecordings, backgroundRecordings, { preserveLlmModel });
    }
  };
  // P0-1 可观测性：mixed 失配时本轮打了真机却不写盘，必须显式说清，
  // 否则作者会以为"跑过了录制就更新了"（旧隐式自愈行为）。条件与文案抽成纯函数锁定。
  if (shouldWarnNoWrite(mode, stepRecordings.size, canPersist)) {
    console.warn(noWriteWarning(caseDef.id, realMode));
  }
  if (!effectiveDeferSave) {
    await doSaveRecording();
  }

  // 6. Write run-result.json
  const snapshot: RunResultSnapshot = {
    case_id: caseDef.id,
    user_id: userId,
    mode,
    ran_at: new Date().toISOString(),
    steps: snapshotSteps,
  };
  await fse.writeJson(path.join(dataDir, "run-result.json"), snapshot, { spaces: 2 });

  return {
    steps: results,
    dataDir,
    userId,
    mode,
    ...(effectiveDeferSave ? { saveRecording: doSaveRecording } : {}),
  };
}
