/**
 * sse-client.mjs — SSE 流解析客户端（认批次事件）。
 *
 * POST /api/chat/:userId 发长程任务后，后端返回 text/event-stream 长连接。
 * 本模块用 Node 原生 fetch + ReadableStream 读 SSE，解析 6 种批次进度事件
 * （progress-types.ts）+ done + error，聚合成 batchState。
 *
 * 不依赖 curl/python，纯 Node v20 ESM。
 */

/**
 * @typedef {Object} SubtaskRecord
 * @property {string} taskId
 * @property {string} type
 * @property {string|null} parentId
 * @property {string} label
 * @property {"completed"|"failed"|"running"|null} status
 * @property {string} reportSummary
 */

/**
 * @typedef {Object} BatchState
 * @property {string|null} batchId
 * @property {number} taskCount
 * @property {number} concurrency
 * @property {string|null} rootRequest
 * @property {SubtaskRecord[]} subtasks
 * @property {boolean} reviewPhase
 * @property {string|null} batchDoneStatus
 * @property {string} batchDoneSummary
 * @property {string|null} traceId
 * @property {boolean} doneError
 * @property {Array<{errorType: string, content: string}>} errors
 * @property {object[]} rawEvents
 * @property {boolean} timedOut
 * @property {boolean} streamClosed
 */

export function newBatchState() {
  return {
    batchId: null,
    taskCount: 0,
    concurrency: 0,
    rootRequest: null,
    subtasks: [],
    reviewPhase: false,
    batchDoneStatus: null,
    batchDoneSummary: "",
    traceId: null,
    doneError: false,
    errors: [],
    rawEvents: [],
    timedOut: false,
    streamClosed: false,
    disconnected: false,
    disconnectError: null,
  };
}

/**
 * 处理单个 SSE 事件，更新 batchState。
 * @param {object} event - SSE data JSON
 * @param {BatchState} state
 */
function handleEvent(event, state) {
  state.rawEvents.push(event);
  const t = event.type;
  switch (t) {
    case "batch_start":
      state.batchId = event.batchId ?? null;
      state.taskCount = event.taskCount ?? 0;
      state.concurrency = event.concurrency ?? 0;
      state.rootRequest = event.rootRequest ?? null;
      break;
    case "subtask_start": {
      const existing = state.subtasks.find((s) => s.taskId === event.taskId);
      if (existing) {
        existing.type = event.taskType ?? existing.type;
        existing.parentId = event.parentId ?? existing.parentId;
        existing.label = event.label ?? existing.label;
        existing.status = "running";
      } else {
        state.subtasks.push({
          taskId: event.taskId,
          type: event.taskType ?? "",
          parentId: event.parentId ?? null,
          label: event.label ?? "",
          status: "running",
          reportSummary: "",
        });
      }
      break;
    }
    case "subtask_status": {
      const s = state.subtasks.find((x) => x.taskId === event.taskId);
      if (s) s.status = "running"; // phase 更新仍在跑
      break;
    }
    case "subtask_end": {
      const s = state.subtasks.find((x) => x.taskId === event.taskId);
      if (s) {
        s.status = event.status ?? "failed";
        s.reportSummary = event.reportSummary ?? "";
      }
      break;
    }
    case "batch_review":
      state.reviewPhase = true;
      break;
    case "batch_done":
      state.batchDoneStatus = event.status ?? null;
      state.batchDoneSummary = event.summary ?? "";
      break;
    case "done":
      state.traceId = event.trace_id ?? null;
      state.doneError = event.error === true;
      state.streamClosed = true;
      break;
    case "error":
      state.errors.push({
        errorType: event.errorType ?? "unknown",
        content: event.content ?? "",
      });
      break;
    default:
      // 普通 chat 事件（text/tool_call_start/tool_call_end/step_timing）等
      // 长程任务主界面不展示这些（planner turn 不进主 SSE），但保留留档
      break;
  }
}

/**
 * 解析 SSE 文本流。逐行解析，data: 开头行 JSON.parse。
 * @param {string} text
 * @param {BatchState} state
 */
function parseSseText(text, state) {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data: ")) continue;
    const jsonStr = trimmed.slice(6);
    try {
      const event = JSON.parse(jsonStr);
      handleEvent(event, state);
    } catch {
      // 非 JSON data 行（如心跳），忽略
    }
  }
}

/**
 * 发送 chat 请求并解析 SSE 流，直到 done 或超时。
 *
 * @param {Object} opts
 * @param {string} opts.url - http://localhost:PORT/api/chat/:userId
 * @param {string} opts.prompt
 * @param {string|null} [opts.selectedNodeId]
 * @param {number} [opts.timeoutSec=600]
 * @param {BatchState} [opts.state] - 可传入预初始化 state
 * @returns {Promise<BatchState>}
 */
export async function runChatSse(opts) {
  const { url, prompt, selectedNodeId } = opts;
  const timeoutSec = opts.timeoutSec ?? 600;
  const state = opts.state ?? newBatchState();

  const body = { message: prompt };
  if (selectedNodeId) body.selected_node_id = selectedNodeId;

  const controller = new AbortController();
  const timer = setTimeout(() => {
    state.timedOut = true;
    controller.abort(new Error(`timeout after ${timeoutSec}s`));
  }, timeoutSec * 1000);

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      state.errors.push({
        errorType: "http_error",
        content: `HTTP ${res.status}: ${await res.text().catch(() => "")}`,
      });
      state.streamClosed = true;
      return state;
    }

    // 读 SSE 流。Node v20 fetch 的 res.body 是 ReadableStream。
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // 按行处理已完整的行，保留最后半行
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data: ")) continue;
        try {
          const event = JSON.parse(trimmed.slice(6));
          handleEvent(event, state);
          // done 收到后即可停止读流
          if (event.type === "done") break;
        } catch {
          // 非 JSON，忽略
        }
      }
      if (state.streamClosed) break;
    }
    // flush 残留 buffer
    if (buffer.trim().startsWith("data: ")) {
      try {
        const event = JSON.parse(buffer.trim().slice(6));
        handleEvent(event, state);
      } catch {
        // 忽略
      }
    }
    if (!state.streamClosed) state.streamClosed = true;
  } catch (err) {
    if (state.timedOut) {
      // 超时，已在 timer 里标记
    } else {
      // SSE 连接中途断开（fetch failed / terminated）。
      // 长程任务可能 planner turn 期间 SSE 长时间无数据流，连接被网络层断开，
      // 但后端任务仍在跑。标记 streamClosed=false + disconnect，让 runner 轮询兜底。
      state.disconnected = true;
      state.disconnectError = err instanceof Error ? err.message : String(err);
      state.errors.push({
        errorType: "fetch_error",
        content: state.disconnectError,
      });
    }
  } finally {
    clearTimeout(timer);
  }

  return state;
}
