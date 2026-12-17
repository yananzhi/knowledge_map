/**
 * Shared node-ID remapping helpers used by both clone (map-service) and
 * import/export (share-service).
 *
 * These are the single source of truth for rewriting node ID references when
 * node IDs change — in HTML `/api/pages/{userId}/{nodeId}/` URLs and in extra
 * JSON files (wrongbook.json / quiz-evaluation.json).
 *
 * Implementation note: the matcher is built from `idMap.keys()` (longest-first),
 * NOT from a hardcoded ID regex. This correctly handles node IDs that contain
 * digits (e.g. `grade4-vocab`, `math2`) which a `[a-z]+(-[a-z]+)*` regex would
 * silently miss. The previous clone-only implementation had that bug.
 */

/**
 * Rewrite `/api/pages/{userId}/{oldId}/` URLs in HTML content to use new node
 * IDs, and rewrite the userId segment to `importingUserId` (fixes cross-user
 * imports where exported HTML pointed at the exporter's userId). For same-user
 * clone/rename, pass the current userId so the segment is preserved.
 *
 * 匹配形状（ beyond 相对路径+尾斜杠）：
 * - 无尾 `/`、带 `?query` / `#hash` 同改写（按包内 id 集合判定，不靠尾杠）；
 * - 绝对 URL（`https://host/api/pages/…`）彻底内化为本站相对路径（host 不保留，
 *   否则导入后点击仍出站）；
 * - `srcset` / `data-href` / JS 字符串内的同形子串走同一条子串规则；
 *   非标签 URL 属性的 JS 代码逻辑本身不碰。
 * 包外 id（不在 idMap）一律不动（I35 锁定）。
 *
 * No-op when idMap is empty（空包无已知 id，无法区分本站引用与外站同形路径，宁可不动）。
 */
export function remapHtmlUrls(
  html: string,
  idMap: Map<string, string>,
  importingUserId: string,
): string {
  if (idMap.size === 0) return html;

  // Longest ids first so e.g. "category" is matched before "cat".
  const oldIds = [...idMap.keys()].sort((a, b) => b.length - a.length);
  const escaped = oldIds.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const idAlternation = escaped.join("|");

  // 可选的绝对前缀 + /api/pages/{userId}/{nodeId} + 终止符（/ ? # " ' ` 空白 > ) 或串尾）。
  // userId 取“非斜杠/空白/引号/尖括号”段，避免把属性尾巴吞进匹配。
  const re = new RegExp(
    `(https?://[^\\s"'<>]+)?/api/pages/([^/\\s"'<>]+)/(${idAlternation})(?=[/?#"'\`\\s>)|$])`,
    "g",
  );
  return html.replace(re, (_match, _absolutePrefix, _userId, oldId) => {
    const newId = idMap.get(oldId);
    // 绝对 URL 内化为本站相对路径（host 丢弃）；相对路径保留相对形状，仅换 user+id。
    return `/api/pages/${importingUserId}/${newId ?? oldId}`;
  });
}

/**
 * Remap node ID references inside extra JSON files (wrongbook.json,
 * quiz-evaluation.json).
 *
 * These files contain node IDs in specific fields:
 * - wrongbook.json: parent_node_id, entries[].source_exam_nodes,
 *   entries[].wrong_records[].exam_node_id
 * - quiz-evaluation.json: parent_node_id
 *
 * 语义（与 relations 对齐，包外不留野指针）：
 * - 数组 `source_exam_nodes`：未命中映射的直接剔除（数组容得下缺项）；
 * - 标量 `parent_node_id` / `exam_node_id`：命中则改写，未命中保留原值——
 *   两处文件 schema 要求其为必填 string，且正常包里它们就是拥有页自身的 id
 *   （随页同行，必在映射内）；包外值保留是“修不比烂”：删了反破坏文件合法性。
 * - 坏串**抛中文错**（文件名点名）：静默落盘只会把爆炸推迟到下次读取。
 *
 * We parse the JSON, walk the known fields, and rewrite any IDs found in idMap.
 * Unknown fields are left untouched — this is a targeted remap, not a blanket
 * string replacement. No-op when idMap is empty.
 */
export function remapExtraJsonIds(
  rawJson: string,
  idMap: Map<string, string>,
  filename = "extra.json",
): string {
  if (idMap.size === 0) return rawJson;

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(rawJson);
  } catch {
    throw new Error(`导入失败：${filename} 不是合法 JSON`);
  }

  // Remap parent_node_id (present in both wrongbook.json and quiz-evaluation.json)
  if (typeof data.parent_node_id === "string") {
    const mapped = idMap.get(data.parent_node_id);
    if (mapped) data.parent_node_id = mapped;
  }

  // Remap wrongbook-specific fields
  if (Array.isArray(data.entries)) {
    for (const entry of data.entries as Record<string, unknown>[]) {
      // source_exam_nodes: string[] — 包外引用直接剔除（与 relations 同语义，不留野指针）
      if (Array.isArray(entry.source_exam_nodes)) {
        entry.source_exam_nodes = (entry.source_exam_nodes as string[]).filter((id) => idMap.has(id)).map(
          (id) => idMap.get(id) ?? id,
        );
      }
      // wrong_records[].exam_node_id
      if (Array.isArray(entry.wrong_records)) {
        for (const record of entry.wrong_records as Record<string, unknown>[]) {
          if (typeof record.exam_node_id === "string") {
            const mapped = idMap.get(record.exam_node_id);
            if (mapped) record.exam_node_id = mapped;
          }
        }
      }
    }
  }

  return JSON.stringify(data, null, 2);
}

/** Remap mastery exam references while keeping required scalar fields schema-valid. */
export function remapMasteryJsonIds(
  rawJson: string,
  idMap: ReadonlyMap<string, string>,
  externalRefs: "keep" | "drop",
): string {
  if (idMap.size === 0) return rawJson;

  let data: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    data = parsed as Record<string, unknown>;
  } catch {
    throw new Error("Import failed: mastery.json contains invalid JSON");
  }

  if (Array.isArray(data.concepts)) {
    for (const concept of data.concepts) {
      if (concept === null || typeof concept !== "object" || Array.isArray(concept)) continue;
      const record = concept as Record<string, unknown>;
      const sourceExamNode = record.source_exam_node;
      if (typeof sourceExamNode !== "string") continue;
      const mapped = idMap.get(sourceExamNode);
      if (mapped !== undefined) record.source_exam_node = mapped;
      else if (externalRefs === "drop" && sourceExamNode.length > 0) record.source_exam_node = "";
    }
  }

  return JSON.stringify(data, null, 2);
}

export {
  remapExplicitPageNodeId,
  remapNotePackageLinks,
  rewriteMarkdownNodeLinks,
  scanMarkdownNodeLinks,
} from "./note-links.js";
