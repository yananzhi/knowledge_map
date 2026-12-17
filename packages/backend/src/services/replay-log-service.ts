import fse from "fs-extra";
import path from "node:path";
import crypto from "node:crypto";
import type { UserStep, DebugStep, ReplayStep } from "@knowledge-world/shared";

export class ReplayLogService {
  private dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  private logPath(userId: string): string {
    return path.join(this.dataDir, userId, "replay-log.jsonl");
  }

  private generateStepId(prefix: string): string {
    const ts = Date.now().toString(36);
    const rand = crypto.randomBytes(4).toString("hex");
    return `${prefix}_${ts}_${rand}`;
  }

  generateUserStepId(): string {
    return this.generateStepId("us");
  }

  generateDebugStepId(): string {
    return this.generateStepId("ds");
  }

  async appendUserStep(userId: string, step: Omit<UserStep, "step_id"> & { step_id?: string }): Promise<UserStep> {
    const fullStep: UserStep = {
      ...step,
      step_id: step.step_id ?? this.generateUserStepId(),
    } as UserStep;

    await fse.appendFile(this.logPath(userId), JSON.stringify(fullStep) + "\n");
    return fullStep;
  }

  async appendDebugStep(userId: string, step: Omit<DebugStep, "step_id"> & { step_id?: string }): Promise<DebugStep> {
    const fullStep: DebugStep = {
      ...step,
      step_id: step.step_id ?? this.generateDebugStepId(),
    } as DebugStep;

    await fse.appendFile(this.logPath(userId), JSON.stringify(fullStep) + "\n");
    return fullStep;
  }

  async readAllSteps(userId: string): Promise<ReplayStep[]> {
    const logFile = this.logPath(userId);
    try {
      const content = await fse.readFile(logFile, "utf-8");
      return content
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  }

  async readUserSteps(userId: string): Promise<UserStep[]> {
    const steps = await this.readAllSteps(userId);
    return steps.filter((s): s is UserStep => s.step_type === "user");
  }

  async readDebugStepsForUserStep(userId: string, userStepId: string): Promise<DebugStep[]> {
    const steps = await this.readAllSteps(userId);
    return steps.filter((s): s is DebugStep => s.step_type === "debug" && s.parent_user_step_id === userStepId);
  }

  async getStepById(userId: string, stepId: string): Promise<ReplayStep | null> {
    const steps = await this.readAllSteps(userId);
    return steps.find((s) => s.step_id === stepId) ?? null;
  }

  async getUserStepsRange(userId: string, offset: number, limit: number): Promise<UserStep[]> {
    const userSteps = await this.readUserSteps(userId);
    return userSteps.slice(offset, offset + limit);
  }

  async findStepByCommitHash(userId: string, hash: string): Promise<UserStep | null> {
    const userSteps = await this.readUserSteps(userId);
    return userSteps.find((s) => s.post_commit_hash === hash || s.pre_commit_hash === hash) ?? null;
  }

  async getStepsFromCommit(userId: string, hash: string): Promise<UserStep[]> {
    const userSteps = await this.readUserSteps(userId);
    const idx = userSteps.findIndex((s) => s.pre_commit_hash === hash);
    if (idx === -1) return [];
    return userSteps.slice(idx);
  }
}
