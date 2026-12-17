import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { logWarn } from "./logger.js";

export interface CurriculumPrerequisite {
  concept: string;
  required_mastery: "mastered" | "learning";
}

export interface CurriculumConcept {
  concept: string;
  subject: string;
  level: string;
  prerequisites: CurriculumPrerequisite[];
}

export interface CurriculumFile {
  _version: number;
  description?: string;
  concepts: CurriculumConcept[];
}

/**
 * CurriculumService — 实验期最小跨学科 Registry（tudy-plan-profile 分支）。
 * 数据文件：packages/backend/data/curriculum/cross-middle.json（15-25 概念，含跨科边）。
 * 仅在 USE_CURRICULUM_PROFILE=1 时由 ProfileService 使用。
 */
export class CurriculumService {
  private cache: CurriculumFile | null = null;
  private cachePath: string | null = null;

  constructor(private readonly dataDir: string) {}

  private curriculumPath(): string {
    return path.join(this.dataDir, "curriculum", "cross-middle.json");
  }

  private fallbackPath(): string {
    // 实验 Registry 随代码跟踪，不在 dataDir（被 .gitignore 忽略），回退到 src/curriculum
    const serviceDir = path.dirname(fileURLToPath(import.meta.url));
    return path.join(serviceDir, "..", "curriculum", "cross-middle.json");
  }

  async load(): Promise<CurriculumFile | null> {
    const candidates = [this.curriculumPath(), this.fallbackPath()];
    for (const p of candidates) {
      if (this.cache && this.cachePath === p) return this.cache;
      try {
        if (!(await fse.pathExists(p))) continue;
        const raw = await fse.readJson(p);
        if (!Array.isArray(raw.concepts)) continue;
        this.cache = raw as CurriculumFile;
        this.cachePath = p;
        return this.cache;
      } catch (err) {
        logWarn("curriculum-service: load failed", { err: err instanceof Error ? err.message : String(err) });
        continue;
      }
    }
    return null;
  }

  /** 按 concept 名查条目（trim 精确匹配） */
  async findConcept(concept: string): Promise<CurriculumConcept | null> {
    const file = await this.load();
    if (!file) return null;
    const key = concept.trim();
    return file.concepts.find((c) => c.concept.trim() === key) ?? null;
  }

  /** 该学科下的所有概念（用于建树） */
  async conceptsBySubject(subject: string): Promise<CurriculumConcept[]> {
    const file = await this.load();
    if (!file) return [];
    const key = subject.trim();
    return file.concepts.filter((c) => c.subject.trim() === key);
  }

  /** 所有学科名（去重） */
  async subjects(): Promise<string[]> {
    const file = await this.load();
    if (!file) return [];
    return [...new Set(file.concepts.map((c) => c.subject.trim()))];
  }

  /** 清缓存（测试用） */
  clearCache(): void {
    this.cache = null;
    this.cachePath = null;
  }
}

export function isCurriculumProfileEnabled(): boolean {
  return process.env.USE_CURRICULUM_PROFILE === "1";
}
