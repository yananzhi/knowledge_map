import fse from "fs-extra";
import path from "node:path";
import {
  SelectionPromptsFileSchema,
  SelectionPromptsPutBodySchema,
  defaultSelectionPrompts,
  type SelectionPrompt,
} from "@knowledge-world/shared";
import { logWarn } from "./logger.js";

/**
 * 划选菜单预设提示词存储（跨设备共享）。
 *
 * 文件：{sharedSettingsDataDir}/{userKey}/selection-prompts.json
 *   - V1：<space>/settings/selection-prompts.json
 *   - 旧布局：<root>/<userId>/selection-prompts.json
 * 与 skills-state.json 同属共享设置目录下的独立文件，不碰 config.json，
 * 不触发 CURRENT_DATA_VERSION 升级；文件自带 version: 1。
 */

export const SELECTION_PROMPTS_FILE = "selection-prompts.json";
export const SELECTION_PROMPTS_VERSION = 1;

export interface SelectionPromptsReadResult {
  readonly prompts: SelectionPrompt[];
  /** true = 磁盘上有用户自定义过的文件；false = 使用内置默认预设。 */
  readonly customized: boolean;
}

export class SelectionPromptsService {
  constructor(private readonly dataDir: string) {}

  filePath(userKey: string): string {
    return path.join(this.dataDir, userKey, SELECTION_PROMPTS_FILE);
  }

  /** fail-open 读：缺席/损坏一律回退内置默认预设，绝不抛（菜单不能因此崩掉）。 */
  async readPrompts(userKey: string): Promise<SelectionPromptsReadResult> {
    const file = this.filePath(userKey);
    try {
      if (!(await fse.pathExists(file))) {
        return { prompts: defaultSelectionPrompts(), customized: false };
      }
      const raw: unknown = await fse.readJson(file);
      const parsed = SelectionPromptsFileSchema.parse(raw);
      return {
        prompts: parsed.prompts.map((p) => ({ ...p })),
        customized: true,
      };
    } catch (err) {
      logWarn("selection-prompts: file unreadable, falling back to defaults", {
        userKey,
        err: err instanceof Error ? err.message : String(err),
      });
      return { prompts: defaultSelectionPrompts(), customized: false };
    }
  }

  /** 全量覆盖写（先 zod 校验；调用方负责把校验失败映射为 400）。 */
  async savePrompts(userKey: string, prompts: readonly SelectionPrompt[]): Promise<SelectionPrompt[]> {
    const parsed = SelectionPromptsPutBodySchema.parse({ prompts });
    const file = this.filePath(userKey);
    await fse.ensureDir(path.dirname(file));
    const fileBody = { version: SELECTION_PROMPTS_VERSION, prompts: parsed.prompts };
    await fse.writeJson(file, fileBody, { spaces: 2 });
    return parsed.prompts.map((p) => ({ ...p }));
  }
}
