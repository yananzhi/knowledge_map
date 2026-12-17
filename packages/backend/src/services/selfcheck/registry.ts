/**
 * selfcheck/registry.ts — 探针 + 修复映射注册表。
 *
 * 约束（注册时 fail-loud）：
 *  - RepairDescriptor.needsConfirm 恒为 true（零免确认已拍板）。
 *  - 有 toolName ⇒ needsSnapshot 必须 true（修盘前强制快照）。
 *  - 无 toolName ⇒ manualGuide 必填（≥10 字，可读性契约）。
 *  - Finding 结构校验：有 toolHint 要求 tool 非空 + args 为对象 + recheck；
 *    无 toolHint 有 fix 要求 manualGuide + recheck；无 fix 要求 detail ≥20 字。
 */

import type {
  Fixability,
  SelfcheckFinding,
  SelfcheckProbe,
} from "./types.js";

export interface RepairDescriptor {
  readonly checkId: string;
  /** 如 "archive" | "adopt" | "backfill" | "manual"。 */
  readonly kind: string;
  /** 在册工具名；无工具的项省略。 */
  readonly toolName?: string;
  /** 无 toolName 时必填。 */
  readonly manualGuide?: string;
  readonly needsConfirm: true;
  readonly needsSnapshot: boolean;
}

const probes = new Map<string, SelfcheckProbe>();
const repairs = new Map<string, RepairDescriptor[]>();

export function _clearSelfcheckRegistry(): void {
  probes.clear();
  repairs.clear();
}

export function registerProbe(probe: SelfcheckProbe): void {
  if (!probe.id || probe.id.trim().length === 0) {
    throw new Error("selfcheck: probe.id 不能为空");
  }
  if (probe.readOnly !== true) {
    throw new Error(`selfcheck: 探针 ${probe.id} 必须 readOnly:true（L0 铁律）`);
  }
  const existing = probes.get(probe.id);
  if (existing && existing !== probe) {
    throw new Error(`selfcheck: 探针 ${probe.id} 重复注册且定义不一致`);
  }
  probes.set(probe.id, probe);
}

export function registerRepair(descriptor: RepairDescriptor): void {
  if (!descriptor.checkId || descriptor.checkId.trim().length === 0) {
    throw new Error("selfcheck: repair.checkId 不能为空");
  }
  if (descriptor.needsConfirm !== true) {
    throw new Error(`selfcheck: 修复 ${descriptor.checkId}/${descriptor.kind} 必须 needsConfirm:true（零免确认）`);
  }
  if (descriptor.toolName) {
    if (descriptor.toolName.trim().length === 0) {
      throw new Error(`selfcheck: 修复 ${descriptor.checkId}/${descriptor.kind} toolName 不能为空字符串`);
    }
    if (descriptor.needsSnapshot !== true) {
      throw new Error(`selfcheck: 修复 ${descriptor.checkId}/${descriptor.kind} 有工具必须 needsSnapshot:true（修前快照）`);
    }
  } else {
    const guide = descriptor.manualGuide ?? "";
    if (guide.length < 10) {
      throw new Error(`selfcheck: 修复 ${descriptor.checkId}/${descriptor.kind} 无工具必须附 manualGuide（≥10 字）`);
    }
  }
  const list = repairs.get(descriptor.checkId) ?? [];
  repairs.set(descriptor.checkId, [...list, descriptor]);
}

export function getProbe(id: string): SelfcheckProbe | undefined {
  return probes.get(id);
}

export function listProbes(): SelfcheckProbe[] {
  return [...probes.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function getRepairs(checkId: string): readonly RepairDescriptor[] {
  return repairs.get(checkId) ?? [];
}

/** Finding 结构校验：返回错误列表（空 = 通过）。 */
export function validateFinding(finding: SelfcheckFinding): string[] {
  const errors: string[] = [];
  if (!finding.checkId || finding.checkId.trim().length === 0) errors.push("checkId 不能为空");
  if (!finding.title || finding.title.trim().length === 0) errors.push("title 不能为空");
  if (!finding.detail || finding.detail.trim().length === 0) errors.push("detail 不能为空");
  const fix = finding.fix;
  if (!fix) {
    if (finding.detail.trim().length < 20) {
      errors.push("无 fix 的 finding 必须 human-readable：detail ≥20 字（含定位与下一步）");
    }
    return errors;
  }
  const levels: readonly Fixability[] = ["A", "B", "C"];
  if (!levels.includes(fix.fixability)) errors.push(`fixability 非法：${String(fix.fixability)}`);
  if (!fix.recheck || !fix.recheck.probe || !fix.recheck.expect) {
    errors.push("fix.recheck 必须含 probe + expect");
  }
  if (fix.toolHint) {
    if (!fix.toolHint.tool || fix.toolHint.tool.trim().length === 0) errors.push("toolHint.tool 不能为空");
    if (!fix.toolHint.args || typeof fix.toolHint.args !== "object" || Array.isArray(fix.toolHint.args)) {
      errors.push("toolHint.args 必须是对象（含完整修复参数）");
    }
  } else {
    const guide = fix.manualGuide ?? "";
    if (guide.length < 10) errors.push("无 toolHint 的 fix 必须附 manualGuide（≥10 字）");
  }
  return errors;
}
