/**
 * Format a git commit message into a user-friendly display string.
 *
 * Commit messages follow a convention of `prefix: detail`.
 * This function maps known prefixes to Chinese user-facing descriptions.
 */

/** Mapping of commit message prefixes to user-friendly format strings */
const PREFIX_MAP: ReadonlyArray<[RegExp, (detail: string) => string]> = [
  [/^post-prompt:\s*/, (d) => `对话修改：${d}`],
  [/^pre-prompt:\s*/, (d) => `对话前快照：${d}`],
  [/^pre-delete-session:\s*/, (_d) => `删除会话前快照`],
  [/^session-title:\s*/, (d) => {
    // Extract the title after "→"
    const arrowIdx = d.lastIndexOf("→");
    if (arrowIdx >= 0) {
      return `重命名会话：${d.slice(arrowIdx + 1).trim()}`;
    }
    return `重命名会话：${d}`;
  }],
  [/^pre-batch-delete:\s*/, (d) => {
    const match = d.match(/(\d+)/);
    return `批量删除前快照${match ? `（${match[1]}个节点）` : ""}`;
  }],
  [/^pre-move:\s*/, (d) => `移动节点前快照：${d}`],
  [/^pre-clone:\s*/, (d) => `复制节点前快照：${d}`],
  [/^pre-import:\s*/, () => `导入前快照`],
  [/^post-import:\s*/, (d) => `导入：${d}`],
  [/^migrate:\s*/, (d) => `数据升级：${d}`],
  [/^pre-migrate:\s*/, (d) => `升级前快照：${d}`],
  [/^initial:\s*/, () => `初始版本`],
  [/^debug:pre:\s*/, (d) => `调试：${d} 前`],
  [/^debug:post:\s*/, (d) => `调试：${d} 后`],
  [/^pre-replay:\s*/, (d) => `回放前快照：${d}`],
  [/^post-replay:\s*/, (d) => `回放修改：${d}`],
  [/^revert:\s*/, (d) => d],  // revert messages are already user-friendly
  [/^untrack:\s*/, (d) => d],
];

/**
 * Convert a technical commit message to a user-friendly description.
 * Falls back to the original message if no known prefix matches.
 */
export function formatCommitMessageForUser(message: string): string {
  for (const [regex, formatter] of PREFIX_MAP) {
    const match = message.match(regex);
    if (match) {
      const detail = message.slice(match[0].length);
      return formatter(detail);
    }
  }
  return message;
}
