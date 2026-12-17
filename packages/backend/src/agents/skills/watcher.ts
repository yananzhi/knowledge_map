/**
 * Skill 热加载 watcher（M5）：只盯 `<root>/<skill>/SKILL.md` 的 (mtimeMs, size) 快照。
 * 设计：docs/全面skill化/4. 基础设施详细设计/M5-热加载详细设计.md。
 * 边界（写死，勿扩）：不读内容、不碰 registry（只存数字快照 ⇒ M4 的跨 turn/跨用户隔离证明原样成立）；
 * 进程级懒单例（单根单 watcher，寿命跨 turn）；失败只关"变化日志"，关不掉"生效"（生效靠 M4 每 turn 重读）；
 * 无 revision、无事件总线（registry 每 turn 新生，出生即最新，"过期"没有附着点）。
 * 进程级 watcher 单例不设 LRU 上限（明确不做：根数量 = 项目根+用户根，常态 ≤2，不会膨胀；若未来根数量增长再立项）。
 */

import fs from "node:fs";
import fse from "fs-extra";
import path from "node:path";

/** 单个 SKILL.md 的快照戳（内容无关：只有 mtimeMs + size 二元组）。 */
export interface SkillFileStamp {
  readonly file: string;
  readonly mtimeMs: number;
  readonly size: number;
}

/** 探测接口（仅测试注入；生产用 defaultSnapshot 的 readdir+stat）。 */
export interface SkillRootProbe {
  /** 根缺席/不可读返回 null；否则返回该根下全部 `SKILL.md` 的快照（ASCII 序）。 */
  snapshot(rootDir: string): readonly SkillFileStamp[] | null;
}

export interface SkillWatcherOptions {
  /** fs.watchFile 的 stat 轮询间隔（毫秒），默认 500。 */
  readonly pollIntervalMs?: number;
  /** 观测防抖：距上次 poll 不足该毫秒且未置 dirty 时返回上次结果（只节流观测，从不节流重读）。 */
  readonly debounceMs?: number;
  /** 缺省 console.warn；单测注入捕获。 */
  readonly onWarn?: (message: string) => void;
  readonly probe?: SkillRootProbe;
}

export interface SkillWatcher {
  readonly root: string;
  /** 内容无关的进程单调计数器，仅日志/测试，不门控行为。 */
  changeSeq(): number;
  /** 上次 poll 的变化路径（仅 SKILL.md 的增/删/改）。 */
  lastChanges(): readonly string[];
  pollOnce(): Promise<readonly string[]>;
  /** 幂等。 */
  close(): Promise<void>;
}

interface WatcherState {
  readonly root: string;
  readonly options: SkillWatcherOptions;
  readonly watched: Set<string>;
  baseline: Map<string, SkillFileStamp> | null;
  lastChanges: string[];
  seq: number;
  dirty: boolean;
  lastPollAt: number;
  warnedDisabled: boolean;
}

const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_DEBOUNCE_MS = 200;
const WATCHERS = new Map<string, WatcherState>();

export function ensureSkillWatcher(rootDir: string, options: SkillWatcherOptions = {}): SkillWatcher {
  const root = path.resolve(rootDir);
  let state = WATCHERS.get(root);
  if (state === undefined) {
    state = {
      root, options, watched: new Set<string>(), baseline: null, lastChanges: [],
      seq: 0, dirty: false, lastPollAt: 0, warnedDisabled: false,
    };
    WATCHERS.set(root, state);
    prime(state);
  }
  return wrap(state);
}

/** 一次 turn 起点的观测（M5 §4）：逐根 pollOnce 聚合变化路径与计数器；内部全 try/catch，绝不抛给 turn。 */
export async function tryPollSkillWatchers(
  roots: readonly string[],
  options: SkillWatcherOptions = {},
): Promise<{ readonly changed: readonly string[]; readonly seq: number }> {
  const changed: string[] = [];
  let seq = 0;
  for (const root of roots) {
    try {
      const watcher = ensureSkillWatcher(root, options);
      changed.push(...(await watcher.pollOnce()));
      seq = Math.max(seq, watcher.changeSeq());
    } catch (err) {
      warn(options, `skill watcher: observation failed — hot-reload disabled: ${root} (${String(err)})`);
    }
  }
  return { changed, seq };
}

export async function closeAllSkillWatchers(): Promise<void> {
  for (const state of WATCHERS.values()) disarm(state);
  WATCHERS.clear();
}

/** 仅测试：同步拆掉全部 watcher（含 fs.watchFile 句柄）并清空单例表。 */
export function __resetSkillWatchersForTest(): void {
  for (const state of WATCHERS.values()) disarm(state);
  WATCHERS.clear();
}

function wrap(state: WatcherState): SkillWatcher {
  return {
    root: state.root,
    changeSeq: () => state.seq,
    lastChanges: () => [...state.lastChanges],
    pollOnce: () => pollOnce(state),
    close: async () => {
      if (WATCHERS.get(state.root) === state) WATCHERS.delete(state.root);
      disarm(state);
    },
  };
}

function prime(state: WatcherState): void {
  let snapshot: readonly SkillFileStamp[] | null;
  try {
    snapshot = probeOf(state).snapshot(state.root);
  } catch (err) {
    degrade(state, `skill watcher: observation failed — hot-reload disabled: ${state.root} (${String(err)})`);
    return;
  }
  if (snapshot === null) {
    degrade(state, `skill watcher: root missing or unreadable — hot-reload disabled: ${state.root}`);
    return;
  }
  state.baseline = toMap(snapshot);
  state.lastPollAt = Date.now();
  arm(state, snapshot);
}

async function pollOnce(state: WatcherState): Promise<readonly string[]> {
  const now = Date.now();
  if (!state.dirty && now - state.lastPollAt < (state.options.debounceMs ?? DEFAULT_DEBOUNCE_MS)) {
    return state.lastChanges;
  }
  state.dirty = false;
  state.lastPollAt = now;

  let snapshot: readonly SkillFileStamp[] | null;
  try {
    snapshot = probeOf(state).snapshot(state.root);
  } catch (err) {
    // 层 2：探测抛错 → warn（同 root 一次）+ 保住旧基准 + 下 turn 重试
    degrade(state, `skill watcher: observation failed — hot-reload disabled: ${state.root} (${String(err)})`);
    return [];
  }
  if (snapshot === null) {
    degrade(state, `skill watcher: root missing or unreadable — hot-reload disabled: ${state.root}`);
    return [];
  }
  if (state.baseline === null) {
    // 层 3：首轮成功快照只作基准（正确性不依赖 watcher）
    state.baseline = toMap(snapshot);
    arm(state, snapshot);
    return [];
  }

  const next = toMap(snapshot);
  const changed: string[] = [];
  for (const [file, stamp] of next) {
    const prev = state.baseline.get(file);
    if (prev === undefined || prev.mtimeMs !== stamp.mtimeMs || prev.size !== stamp.size) changed.push(file);
  }
  for (const file of state.baseline.keys()) if (!next.has(file)) changed.push(file);
  state.baseline = next;
  arm(state, snapshot);
  if (changed.length > 0) {
    changed.sort();
    state.seq += 1;
    state.lastChanges = changed;
  }
  return changed;
}

/** fs.watchFile 只作"可能有变化"的提示（置 dirty），真正判定靠 pollOnce 的快照对比。 */
function arm(state: WatcherState, snapshot: readonly SkillFileStamp[]): void {
  const interval = state.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const wanted = new Set<string>([state.root, ...snapshot.map((s) => s.file)]);
  for (const target of wanted) {
    if (state.watched.has(target)) continue;
    try {
      fs.watchFile(target, { interval }, () => {
        state.dirty = true;
      }).unref(); // 不得让进程因观测句柄无法退出（测试/关停）
      state.watched.add(target);
    } catch {
      /* 观测失败只关变化日志：忽略 */
    }
  }
  for (const target of [...state.watched]) {
    if (wanted.has(target)) continue;
    try {
      fs.unwatchFile(target);
    } catch {
      /* 同上 */
    }
    state.watched.delete(target);
  }
}

function disarm(state: WatcherState): void {
  for (const target of [...state.watched]) {
    try {
      fs.unwatchFile(target);
    } catch {
      /* 幂等 */
    }
  }
  state.watched.clear();
}

function degrade(state: WatcherState, message: string): void {
  if (state.warnedDisabled) return;
  state.warnedDisabled = true;
  warn(state.options, message);
}

function warn(options: SkillWatcherOptions, message: string): void {
  (options.onWarn ?? ((m: string) => console.warn(m)))(message);
}

function probeOf(state: WatcherState): SkillRootProbe {
  return state.options.probe ?? { snapshot: defaultSnapshot };
}

function toMap(snapshot: readonly SkillFileStamp[]): Map<string, SkillFileStamp> {
  return new Map(snapshot.map((stamp) => [stamp.file, stamp]));
}

/** 生产探测：紧下一层子目录的 `SKILL.md`（大小写敏感），只看 mtimeMs/size，不读内容。 */
function defaultSnapshot(rootDir: string): readonly SkillFileStamp[] | null {
  let names: string[];
  try {
    names = fse.readdirSync(rootDir);
  } catch {
    return null;
  }
  const out: SkillFileStamp[] = [];
  for (const name of names.filter((n) => !n.startsWith(".")).sort()) {
    const file = path.join(rootDir, name, "SKILL.md");
    try {
      const stat = fse.statSync(file);
      if (stat.isFile()) out.push({ file, mtimeMs: stat.mtimeMs, size: stat.size });
    } catch {
      continue; // 非目录 / 无 SKILL.md / 不可读：与 M3 扫描口径一致，静默忽略
    }
  }
  return out;
}
