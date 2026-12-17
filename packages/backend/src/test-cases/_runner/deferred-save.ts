/**
 * P0-2：断言先行、写盘在后的编排。
 *
 * 动机（见 plan/tmp/2026-09-21-llm-record-replay-reform.md §1.3）：原实现在断言之前
 * 无条件写盘，真机方差流会被固化成录制，之后 only-cached 恒红。把顺序倒过来——
 * 断言全过才调 `saveRecording()`——失败时录制保持上一个好版本。
 *
 * 本文件只做编排、不碰 LLM，所以可用纯单测锁住顺序（keyless）。
 */

/** 带可选写盘闭包的结果形状（CaseResult 的子集，便于单测注入假对象）。 */
export interface DeferredSaveResult {
  saveRecording?: () => Promise<void>;
}

/**
 * 先跑断言，全过才写盘。断言抛错则原样向上传播，`saveRecording` 不会被执行。
 */
export async function assertThenSave<T extends DeferredSaveResult>(
  result: T,
  assertions: (result: T) => Promise<void> | void,
): Promise<void> {
  await assertions(result);
  await result.saveRecording?.();
}
