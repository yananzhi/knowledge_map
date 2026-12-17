/**
 * assembly-hash.ts — 发送三元组 (system, tools, messages) 的 sha256 快照（M1 测量 plumbing）。
 *
 * 纯函数，仅 import node:crypto。对标 KV 缓存命中单元：输入三元组必须与实际发送顺序同构。
 * 白名单投影：messages 只取 {role, content}（丢弃 ts 等落盘字段）；tools 只取 {description, inputSchema}。
 * 2026-09-19（S1/T13）：tools 投影由 `parameters` 改为 `inputSchema`。此前生产恒得 `"null"`，
 * schema 从未进入 `toolsHash`；修复后同一装配的 `toolsHash`/`prefixHash` 与历史 trace 断档
 * （`systemHash` 不变）。跨本次提交前后的 `assembly_tools_hash`/`assembly_prefix_hash` 不可直接比较。
 * 加发送字段必改此处投影（注释约束）。
 * 行内字段分隔符是 U+0000：NUL 不可能出现在模型文本或 JSON 里，故不会与字段内容撞车造成歧义。
 * 源码里写成转义 `\u0000`（早期版本是裸 NUL 字节，会被 git/编辑器判为 binary）；运行期字符串逐位相同，
 * 但分隔符本身不许改——换任何别的分隔符都会让此后新 trace 的 hash 与历史断档（金标见 O5 用例）。
 */

import { createHash } from "node:crypto";

export interface AssemblyInput {
  system: string | undefined | null;
  /** chat-service 发 streamText 前的 tools 对象（key → AgentToolDef，含函数值，不可直接 JSON）。 */
  tools: Record<string, unknown> | undefined | null;
  /** chat-service 发 streamText 前的 messages 数组（含 ts，必须规范化）。 */
  messages: ReadonlyArray<unknown> | undefined | null;
}

export interface AssemblyHash {
  systemHash: string;
  toolsHash: string;
  prefixHash: string;
}

function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

function sha256HexBytes(b: Uint8Array): string {
  return createHash("sha256").update(b).digest("hex");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** image part 投影：字节只进 hash，不进稳定序列化（20MB 逐字节 stringify 会卡死；
 *  同字节同 hash，去重语义不变）。 */
function projectPart(part: unknown): unknown {
  if (isRecord(part) && part.type === "image" && part.image instanceof Uint8Array) {
    return { ...part, image: `sha256:${sha256HexBytes(part.image)}` };
  }
  return part;
}

/** key 排序的稳定序列化（plan §10-2 规范化预案内建第一版）。函数值与 undefined 跳过。 */
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => typeof o[k] !== "function" && o[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
}

function contentString(content: unknown): string {
  if (typeof content === "string") return content;
  // * 2026-09-28 chat images：content 数组里的 image part 只投影字节 hash
  //   （纯文本 string 路径字节级不变，历史 trace hash 不断档）。
  if (Array.isArray(content)) return stableStringify(content.map(projectPart));
  return stableStringify(content);
}

export function hashAssembly(input: AssemblyInput): AssemblyHash {
  // system：字节级原样，不 trim 不归一化。
  const systemHash = sha256Hex(input.system ?? "");

  // tools：按 key 排序 + 只投影可发送稳定子集。
  const tools = input.tools ?? {};
  const toolKeys = Object.keys(tools).sort();
  const toolLines = toolKeys.map((k) => {
    const def = (tools as Record<string, unknown>)[k] as Record<string, unknown> | undefined;
    const description = typeof def?.description === "string" ? (def.description as string) : "";
    return `${k}\u0000${description}\u0000${stableStringify(def?.inputSchema)}`;
  });
  const toolsHash = sha256Hex(toolLines.join("\n"));

  // messages：白名单 {role, content}，丢弃 ts 及未来落盘字段。
  const messages = input.messages ?? [];
  const msgLines = (messages as ReadonlyArray<Record<string, unknown>>).map((m) => {
    const role = typeof m?.role === "string" ? (m.role as string) : "";
    return `${role}\u0000${contentString(m?.content)}`;
  });
  const messagesHash = sha256Hex(msgLines.join("\n"));

  const prefixHash = sha256Hex(`${systemHash}|${toolsHash}|${messagesHash}`);
  return { systemHash, toolsHash, prefixHash };
}
