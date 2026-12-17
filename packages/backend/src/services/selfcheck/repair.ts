/**
 * selfcheck/repair.ts — L3 修复执行器：快照 → 修 → 复检，一次返回回执。
 *
 * 铁律：
 *  - 修前必须 `autoCommitIfAvailable` 留快照（返回 hash 写进回执，回退按钮直接指它）。
 *  - git 不可用时不硬拦（优雅降级），但回执 `snapshotTaken:false`，调用方必须
 *    把“无快照”告诉用户/LLM，由确认环节定夺是否继续。
 *  - 复检不通过不断言回滚：把现场留给用户，用修前 hash 走现成 history 回退。
 */

import type { GitStateService } from "../git-state-service.js";

export interface RepairRecheck {
  readonly passed: boolean;
  readonly detail: string;
}

export interface RepairReceipt {
  readonly checkId: string;
  readonly kind: string;
  readonly snapshotTaken: boolean;
  readonly preCommitHash: string | null;
  readonly repairDetail: string;
  readonly recheckPassed: boolean;
  readonly recheckDetail: string;
}

export async function runRepairWithSnapshot(opts: {
  git: GitStateService;
  userId: string;
  checkId: string;
  kind: string;
  snapshotMessage: string;
  repair: () => Promise<string>;
  recheck: () => Promise<RepairRecheck>;
}): Promise<RepairReceipt> {
  let preCommitHash: string | null = null;
  try {
    const commit = await opts.git.autoCommitIfAvailable(opts.userId, opts.snapshotMessage);
    preCommitHash = commit?.fullHash ?? null;
  } catch {
    preCommitHash = null;
  }
  const repairDetail = await opts.repair();
  const recheck = await opts.recheck();
  return {
    checkId: opts.checkId,
    kind: opts.kind,
    snapshotTaken: preCommitHash !== null,
    preCommitHash,
    repairDetail,
    recheckPassed: recheck.passed,
    recheckDetail: recheck.detail,
  };
}
