import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  playNotifySound,
  stopNotifySound,
  unlockNotifyAudio,
  __resetNotifySoundForTest,
} from "./notify-sound.js";

// ---------------------------------------------------------------------------
// Mock WebAudio：jsdom 无 AudioContext，按"录制调用"原则 stub
// ---------------------------------------------------------------------------

interface RecordedOsc {
  freq: number;
  peak: number;
  startedAt: number;
  stoppedAt: number;
}

let oscs: RecordedOsc[];
let resumed: number;
let suspendNext: boolean;

class MockGain {
  gain = {
    value: 0,
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
  };
  connect(): void {}
}

class MockOscillator {
  frequency = { value: 0 };
  type: string = "sine";
  private gainRef: MockGain | null = null;
  connect(g: MockGain): void {
    this.gainRef = g;
  }
  start(at: number): void {
    oscs.push({ freq: this.frequency.value, peak: 0, startedAt: at, stoppedAt: -1 });
  }
  stop(at: number): void {
    const last = oscs[oscs.length - 1];
    if (!last) return;
    last.stoppedAt = at;
    // 包络 ramp 依次是 峰值 → 收尾淡出；取最大值即峰值增益。
    const ramps = this.gainRef?.gain.linearRampToValueAtTime.mock.calls ?? [];
    last.peak = Math.max(0, ...ramps.map((c) => c[0] as number));
  }
}

class MockAudioContext {
  state: string;
  currentTime = 100;
  destination = {};
  constructor() {
    this.state = suspendNext ? "suspended" : "running";
  }
  createOscillator(): MockOscillator {
    return new MockOscillator();
  }
  createGain(): MockGain {
    return new MockGain();
  }
  resume(): Promise<void> {
    resumed++;
    this.state = "running";
    return Promise.resolve();
  }
}

beforeEach(() => {
  oscs = [];
  resumed = 0;
  suspendNext = false;
  __resetNotifySoundForTest();
  vi.stubGlobal("AudioContext", MockAudioContext);
});

afterEach(() => {
  stopNotifySound();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("notify-sound", () => {
  it("done 播放上行双音（880 → 1318.5），ask 播放单个高音", () => {
    playNotifySound("done");
    expect(oscs.map((o) => o.freq)).toEqual([880, 1318.5]);

    __resetNotifySoundForTest();
    oscs = [];
    playNotifySound("ask");
    expect(oscs.map((o) => o.freq)).toEqual([1567.98]);
  });

  it("error 播放下行音（含低音 261.63），与 done 可区分", () => {
    playNotifySound("error");
    const freqs = oscs.map((o) => o.freq);
    expect(freqs).toEqual([659.25, 261.63]);
    expect(freqs[freqs.length - 1]).toBeLessThan(880);
  });

  it("ask 峰值增益高于 done（ask 单声高频，同峰值听上去偏轻）", () => {
    playNotifySound("ask");
    const askPeak = Math.max(...oscs.map((o) => o.peak));
    __resetNotifySoundForTest();
    oscs = [];
    playNotifySound("done");
    const donePeak = Math.max(...oscs.map((o) => o.peak));
    expect(askPeak).toBeGreaterThan(donePeak);
  });

  it("连响 10s 后自动停（不再有新的音型）", () => {
    vi.useFakeTimers();
    playNotifySound("ask");
    const firstRound = oscs.length;
    vi.advanceTimersByTime(9_000);
    expect(oscs.length, "10s 内应反复播放").toBeGreaterThan(firstRound * 2);
    vi.advanceTimersByTime(1_000);
    const atTenSeconds = oscs.length;
    vi.advanceTimersByTime(10_000);
    expect(oscs.length, "响满 10s 应停止").toBe(atTenSeconds);
  });

  it("用户交互（pointerdown / keydown / wheel）立刻打断", () => {
    vi.useFakeTimers();
    for (const ev of ["pointerdown", "keydown", "wheel"] as const) {
      __resetNotifySoundForTest();
      oscs = [];
      playNotifySound("ask");
      document.dispatchEvent(new Event(ev));
      const afterInterrupt = oscs.length;
      vi.advanceTimersByTime(5_000);
      expect(oscs.length, `${ev} 后应停止`).toBe(afterInterrupt);
    }
  });

  it("打断时正在响的音被立即淡出 stop 掉（不等自然结束）", () => {
    vi.useFakeTimers();
    playNotifySound("ask");
    const naturalEnd = oscs[0].stoppedAt;
    expect(naturalEnd, "排程时应已登记自然结束时刻").toBeGreaterThan(0);
    stopNotifySound();
    expect(oscs[0].stoppedAt, "打断应把结束时刻提前到现在").toBeLessThan(naturalEnd);
  });

  it("仅按修饰键（Shift）不打断，普通键打断", () => {
    vi.useFakeTimers();
    playNotifySound("ask");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift" }));
    const afterShift = oscs.length;
    vi.advanceTimersByTime(1_000);
    expect(oscs.length, "Shift 不该打断").toBeGreaterThan(afterShift);

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    const afterEnter = oscs.length;
    vi.advanceTimersByTime(1_000);
    expect(oscs.length, "普通键应打断").toBe(afterEnter);
  });

  it("新提示音顶替旧的（ask 打断 done），同音色重入不重排", () => {
    vi.useFakeTimers();
    playNotifySound("done");
    const doneRounds = oscs.length;
    playNotifySound("ask");
    expect(oscs.slice(doneRounds).map((o) => o.freq)).toEqual([1567.98]);

    const askRounds = oscs.length;
    playNotifySound("ask");
    expect(oscs.length, "同音色重入不应重新计时").toBe(askRounds);
  });

  it("suspended（无手势）时静默跳过、不抛错", () => {
    suspendNext = true;
    expect(() => playNotifySound("done")).not.toThrow();
    expect(oscs).toHaveLength(0);
  });

  it("无 AudioContext 环境静默跳过、不抛错", () => {
    vi.stubGlobal("AudioContext", undefined);
    __resetNotifySoundForTest();
    expect(() => playNotifySound("done")).not.toThrow();
  });

  it("AudioContext 构造抛错时吞掉、不抛到调用方", () => {
    vi.stubGlobal(
      "AudioContext",
      class {
        constructor() {
          throw new Error("boom");
        }
      },
    );
    __resetNotifySoundForTest();
    expect(() => playNotifySound("done")).not.toThrow();
    expect(() => unlockNotifyAudio()).not.toThrow();
  });

  it("unlockNotifyAudio 调 resume 解锁", async () => {
    suspendNext = true;
    unlockNotifyAudio();
    expect(resumed).toBe(1);
  });
});