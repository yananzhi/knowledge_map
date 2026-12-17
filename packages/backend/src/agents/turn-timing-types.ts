/**
 * Turn 耗时细分度量 - 类型定义。
 *
 * 并入 origin/dev 的 turnRegistry 体系：turnRegistry 的 TurnSnapshot 加 steps[]
 * 字段（StepTimingBreakdown[]），让 /api/debug/turns 和 trace.jsonl 的
 * turn_timing 事件能回答"每步时间花在哪"。
 *
 * 核心字段 llm_stream_receive_ms = agent-flow 主循环首个内容 stream_part
 * 到 finish-step 的间隔，是长 turn（如 16 分钟）里绝大部分时间所在
 * （服务端逐 token 吐 + 网络）。设计依据见 plan/tmp/2026-07-15-turn-timing-infra.md。
 */

/** 一个 turn 内单步的细分耗时。
 *  对应 agent-flow.ts 的一个 AI SDK step（onStepFinish 触发一次）。
 *  所有 *_ms 字段为该细分阶段的墙钟耗时；null 表示该阶段未发生或未度量。 */
export interface StepTimingBreakdown {
  step_number: number;

  /** 整步墙钟耗时 = onStepFinish 里的 Date.now()-stepStartTime（混合 prepareStep +
   *  LLM 流式接收 + 工具执行）。与现有 stepTimings[].duration_ms 同义。 */
  total_ms: number;

  /** prepareStep 回调耗时（refresh system prompt，仅上一步 mapDirty 时有 IO）。 */
  prepare_step_ms: number | null;

  /** LLM 请求->首响应头耗时。来自 [llm-fetch] RESPONSE 的 durationMs
   *  （= TCP+TLS+服务端 TTFB），经 AsyncLocalStorage 回传。
   *  null 表示 ALS 未透传或该步非真实 LLM 调用。 */
  llm_connect_ms: number | null;

  /** LLM 流式接收耗时 -- 本设计最关键字段。
   *  定义：fullStream 主循环里，从首个产生内容的 stream_part（text-delta /
   *  tool-call / reasoning）到该步 finish-step part 之间的墙钟间隔。
   *  这是长 turn 里绝大部分时间所在（服务端逐 token 吐 + 网络）。 */
  llm_stream_receive_ms: number | null;

  /** 该步内工具执行总耗时（粗估 = total - llm_stream_receive - prepare - connect）。 */
  tool_exec_ms: number | null;

  /** 该步内观测到的 stream_part 计数，用于诊断"长时间无 token"是网络静默还是真在生成。 */
  stream_part_count: number;

  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    reasoning_tokens?: number;
    text_tokens?: number;
    total_tokens?: number;
  };
  finish_reason?: string;
}

/** turn 级阶段耗时（对应 chat.ts 的 withWriteLockTimed 包裹范围）。
 *  null = 该阶段未发生或未度量。 */
export interface TurnPhaseTimings {
  lock_wait_ms: number | null;
  pre_commit_ms: number | null;
  agent_flow_ms: number | null;
  post_commit_ms: number | null;
  replay_log_ms: number | null;
}

/** AsyncLocalStorage store：让 fetch 拦截器（llm.ts）回传 llm_connect_ms
 *  给当前 turn 的 agent-flow，不改任何函数签名。 */
export interface TurnTimingAlsStore {
  /** fetch 首响应到达时回调，传入当前 step 号和 REQUEST->首响应头耗时。 */
  onLlmConnect?: (stepNumber: number, ms: number) => void;
  /** 当前 step 号（agent-flow 每步开始时更新）。 */
  currentStep: number;
}
