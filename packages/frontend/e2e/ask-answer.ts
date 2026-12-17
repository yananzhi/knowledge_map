import type { Page } from "@playwright/test";

/**
 * ask-answer.ts — 自动应答 `ask_user` 卡片（e2e 专用基建）。
 *
 * 背景（2026-10-17 定位）：Skill 系统重构后，Agent 会在动手**之前**追问——
 * 例如 batch skill 的硬规则「批量出题/练习页且没说难度时，先 ask_user 问难度再 start_batch」
 * （见 `agents/skills/batch/definition.ts`）。而 e2e spec 是"发一句就等卡片"的旧形态，
 * **没人回答** → 回合停在等用户作答 → 永远等不到 `start_batch`/建页 → 超时误报为产品 bug。
 *
 * 用法（**不要 await**，让它与 spec 自己的等待并行跑）：
 *   void autoAnswerAsks(page, { deadlineMs: 5 * 60 * 1000 });
 *   await page.locator(".tool-result-card", { hasText: "后台批量任务已启动" }).first().waitFor(...);
 *
 * 语义：每出现一张可提交的 ask 卡片，就选**第一个选项**（无选项则填自由文本）并点「提交」；
 * 卡片被替换成「用户已回答」后自动跳过；到 deadline 或页面关闭即安静退出，不抛错。
 */
export async function autoAnswerAsks(
  page: Page,
  opts: { deadlineMs?: number; pollMs?: number; freeText?: string } = {},
): Promise<number> {
  const deadline = Date.now() + (opts.deadlineMs ?? 5 * 60 * 1000);
  const pollMs = opts.pollMs ?? 500;
  const freeText = opts.freeText ?? "都可以";
  let answered = 0;

  // 整体 try/catch（2026-10-18 修）：本函数是 fire-and-forget 的，测试结束后残留的
  // waitForTimeout/locator 调用会抛 "page.waitForTimeout: Test ended"，被 Playwright 记成
  // **用例失败**并掩盖真实断言（实测 skill-batch-trigger / skill-system-review E2E-5A 都被它顶掉）。
  // 助手只做"尽力应答"，任何异常都必须安静吞掉，绝不能影响用例结论。
  try {
    while (Date.now() < deadline) {
      if (page.isClosed()) return answered;
      answered += await answerOnce(page, freeText);
    }
  } catch {
    return answered;
  }
  return answered;
}

/** 单轮扫描：每张仍可提交的 ask 卡片选首项并提交，返回本轮提交数。内部同样不得抛。 */
async function answerOnce(page: Page, freeText: string): Promise<number> {
  let submitted = 0;
  try {
    // 仍在等用户作答的卡片：AskUserCard 是 role="group" + aria-labelledby="ask-<id>-q"
    const cards = page.locator('div[role="group"][aria-labelledby^="ask-"]');
    const count = await cards.count();
    for (let i = 0; i < count; i++) {
      const card = cards.nth(i);
      const submit = card.getByRole("button", { name: "提交" });
      const canSubmit = await submit.isVisible().catch(() => false);
      if (!canSubmit) continue;

      const option = card.locator('input[type="radio"], input[type="checkbox"]').first();
      if ((await option.count().catch(() => 0)) > 0) {
        await option.check({ force: true, timeout: 3000 }).catch(async () => {
          await option.click({ force: true, timeout: 3000 }).catch(() => undefined);
        });
      } else {
        const free = card.locator("textarea").first();
        if ((await free.count().catch(() => 0)) > 0) {
          await free.fill(freeText, { timeout: 3000 }).catch(() => undefined);
        }
      }

      const clicked = await submit.click({ timeout: 5000 }).then(() => true).catch(() => false);
      if (clicked) submitted++;
    }
    if (submitted === 0) await page.waitForTimeout(500);
  } catch {
    return submitted;
  }
  return submitted;
}
