import type { MapRoot, KnowledgeNode, ChatNoteProposalRef } from "@knowledge-world/shared";

// ---------------------------------------------------------------------------
// Types (unchanged)
// ---------------------------------------------------------------------------

export interface FullMapData extends MapRoot {
  nodes: Record<string, KnowledgeNode & {
    has_html: boolean;
    has_note: boolean;
    html_file?: string;
    is_link: boolean;
    target_label?: string;
    note_source_id?: string;
  }>;
}

/** V15 软链接 tab 横幅信息：哪个 link、指向哪个真节点（随 tab 存，刷新不丢）。 */
export interface LinkInfo {
  linkId: string;
  linkLabel: string;
  targetId: string;
  targetLabel: string;
}

export interface ToolResultItem {
  call_id: string;
  tool_name: string;
  display: string;
  detail?: string;
  link?: string;
  status: "loading" | "success" | "error" | "rejected";
  rejection_reason?: string;
  duration_ms?: number;
  /** B方案：start_batch 成功卡片携带 batch_id（会话落盘即消息↔后台任务关联真相）。 */
  batch_id?: string;
  /** 笔记建议的小型引用；状态与正文另经 notes proposal 接口读取。 */
  noteProposal?: ChatNoteProposalRef;
}
