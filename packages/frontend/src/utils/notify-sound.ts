/**
 * 轮次完成 / 待操作提示音（WebAudio 合成短音，无外部音频文件）。
 *
 * 为什么不用音频文件：mp3/wav 要进 Electron 打包的 extraResources/asarUnpack，
 * 触"打包编码红线"；Oscillator 合成零资源、零依赖，浏览器 + Electron 通用。
 *
 * 行为：提示音连响 REPEAT_MS（10s），期间用户有任何交互（点击 / 键盘 / 滚轮）
 * 就立刻掐掉。best-effort，永不抛错、不阻塞主流程。
 */

export type NotifySoundKind = "done" | "error" | "ask";

/** 默认峰值增益：约 -14 dBFS，靠近但留足余量 */
const DEFAULT_PEAK = 0.2;

/** 连响总时长 ms：响满即止，留给用户反应/作答的时间 */
const REPEAT_MS = 10_000;

/** 打断时的淡出秒数：硬切 osc 会"咔哒"，留 20ms 收尾 */
const STOP_FADE_S = 0.02;

/** 触发"用户已注意到"的交互事件（pointerdown 覆盖触屏 tap） */
const INTERACTION_EVENTS = ["pointerdown", "keydown", "wheel"] as const;

/** 纯修饰键不算"注意到"：按住 Shift 选字不该把提示音掐了 */
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock"]);

interface ToneSpec {
  /** 频率 Hz */
  freq: number;
  /** 相对起始延迟秒 */
  at: number;
  /** 持续秒 */
  dur: number;
  /**
   * 峰值增益，未指定取 DEFAULT_PEAK。
   * 同峰值下，单声短促高频比双音长促中频听上去轻，按音色单独调。
   */
  peak?: number;
}

const TONES: Record<NotifySoundKind, ToneSpec[]> = {
  // 完成：上行双音（A5 → E6），"活干完了"。连响 10s，峰值略抬免得长时间循环发闷。
  done: [
    { freq: 880, at: 0, dur: 0.12, peak: 0.26 },
    { freq: 1318.5, at: 0.12, dur: 0.22, peak: 0.26 },
  ],
  // 异常：下行双音（E5 → C4 偏低），"出问题了"
  error: [
    { freq: 659.25, at: 0, dur: 0.14 },
    { freq: 261.63, at: 0.14, dur: 0.24 },
  ],
  // 待操作：单个高音短"叮"（G6），"该你了"。峰值比其他音色高 ~+4.6dB：单声只有
  // 0.18s、又是 1.5kHz 高频，与 done 的双音同峰值时主观明显偏轻，"该你了"反被漏听。
  ask: [{ freq: 1567.98, at: 0, dur: 0.18, peak: 0.34 }],
};

/** 音型重复周期 ms（连响的"滴滴滴"节奏）：ask 最急，done 最缓 */
const CYCLE_MS: Record<NotifySoundKind, number> = {
  done: 720,
  error: 900,
  ask: 520,
};

let sharedCtx: AudioContext | null = null;
/** 正在响的音色；null = 未在响 */
let activeKind: NotifySoundKind | null = null;
let beepTimer: ReturnType<typeof setInterval> | null = null;
let endTimer: ReturnType<typeof setTimeout> | null = null;
/** 在响的振荡器（只保留最近一轮，≤ 音色长度）：打断时逐个淡出停掉 */
let activeVoices: { osc: OscillatorNode; gain: GainNode }[] = [];
let listening = false;

function getContext(): AudioContext | null {
  try {
    if (sharedCtx) return sharedCtx;
    const AC =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return null;
    sharedCtx = new AC();
    return sharedCtx;
  } catch {
    return null;
  }
}

/**
 * 用户手势中调用（发送消息时），解锁 AudioContext。
 * 解锁失败静默跳过——下次手势再试。
 */
export function unlockNotifyAudio(): void {
  try {
    const ctx = getContext();
    if (!ctx) return;
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {
        /* ignore：非手势上下文 resume 会失败 */
      });
    }
  } catch {
    /* ignore */
  }
}

/** 用户有任何交互（点按钮 / 打字 / 滚轮）→ 立刻掐掉长提示音 */
function onUserInteraction(ev: Event): void {
  if (ev instanceof KeyboardEvent && MODIFIER_KEYS.has(ev.key)) return;
  stopNotifySound();
}

function attachInteractionStop(): void {
  if (listening || typeof document === "undefined") return;
  for (const ev of INTERACTION_EVENTS) {
    document.addEventListener(ev, onUserInteraction, { passive: true });
  }
  listening = true;
}

function detachInteractionStop(): void {
  if (!listening || typeof document === "undefined") return;
  for (const ev of INTERACTION_EVENTS) {
    document.removeEventListener(ev, onUserInteraction);
  }
  listening = false;
}

/**
 * 停止当前提示音（幂等，无声时是 no-op）。
 * 触发点：响满 10s、用户交互、新提示音顶替、显式打断。
 */
export function stopNotifySound(): void {
  if (beepTimer !== null) {
    clearInterval(beepTimer);
    beepTimer = null;
  }
  if (endTimer !== null) {
    clearTimeout(endTimer);
    endTimer = null;
  }
  detachInteractionStop();
  activeKind = null;
  const now = sharedCtx?.currentTime ?? 0;
  for (const v of activeVoices) {
    try {
      v.gain.gain.linearRampToValueAtTime(0.0001, now + STOP_FADE_S);
      v.osc.stop(now + STOP_FADE_S + 0.01);
    } catch {
      /* ignore：节点已 stop / ctx 已关 */
    }
  }
  activeVoices = [];
}

/** 播一轮音型（一次"滴滴"） */
function playOnce(ctx: AudioContext, kind: NotifySoundKind): void {
  try {
    const t0 = ctx.currentTime + 0.02;
    for (const tone of TONES[kind]) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = tone.freq;
      const at = t0 + tone.at;
      // 包络：快速起音 → 指数衰减，避免开关"咔哒"声
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.linearRampToValueAtTime(tone.peak ?? DEFAULT_PEAK, at + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + tone.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(at);
      osc.stop(at + tone.dur + 0.02);
      activeVoices.push({ osc, gain });
    }
    // 上一轮已自然结束的节点不必留
    if (activeVoices.length > TONES[kind].length * 2) activeVoices.splice(0, TONES[kind].length);
  } catch {
    /* ignore */
  }
}

/**
 * 连响 kind 对应的提示音 REPEAT_MS，期间用户一有交互就停。
 * 任何异常内部吞掉（best-effort）。
 */
export function playNotifySound(kind: NotifySoundKind): void {
  const ctx = getContext();
  // 无上下文、或仍被自动播放策略挂起（本次无手势）：跳过，不补播。
  if (!ctx || ctx.state === "suspended") return;
  // 同音色已在响就不重排，否则重复的 done 事件会把 10s 窗口无限顺延
  if (activeKind === kind) return;
  stopNotifySound();

  activeKind = kind;
  playOnce(ctx, kind);
  beepTimer = setInterval(() => playOnce(ctx, kind), CYCLE_MS[kind]);
  endTimer = setTimeout(stopNotifySound, REPEAT_MS);
  attachInteractionStop();
}

/** 仅测试用：停声并重置共享上下文 */
export function __resetNotifySoundForTest(): void {
  stopNotifySound();
  sharedCtx = null;
  activeKind = null;
}