/** 仅对用户明确提出的系统学习请求做确定性兜底。 */
export function explicitlyRequestsSystemLearning(message: string): boolean {
  const compact = message.replace(/\s+/g, "");
  if (/不(?:要|想|用|需要)?系统[的地]?学/.test(compact)) return false;
  return /系统[的地]?学(?:习)?/.test(compact);
}
