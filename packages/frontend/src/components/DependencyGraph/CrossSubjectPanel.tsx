import { useTranslation } from "react-i18next";
import type { SubjectGroup } from "./cross-subject.js";
import { subjectLabel } from "./cross-subject.js";

// ---------------------------------------------------------------------------
// 跨学科引用展开面板（方案 B）。
//
// 画布上跨学科依赖被聚合成一个虚拟节点（按学科），本面板展示其明细：
// 该学科下**具体**被引用了哪些节点、各自类型与学段。
//
// 编辑语义（方案 B）：跨学科边写在**依赖方所在文件**（即当前打开的文件），
// 另一端是外部节点 ⇒ 这里提供"移除该跨学科前置"的操作；新增则走节点面板的
// 前置选择器（外部节点由索引提供）。改动落在当前文件的边上，保存时正常写回。
// ---------------------------------------------------------------------------

export interface CrossSubjectPanelProps {
  group: SubjectGroup;
  /** 移除一条"外部前置 → 当前文件某节点"的引用。 */
  onRemoveReference: (externalId: string, localNodeId: string) => void;
  /** 外部节点 → 它指向的本文件节点 id 列表。 */
  targetsOf: (externalId: string) => string[];
  /** 本文件节点的 id → 名称（用于展示"被谁引用"）。 */
  nameOfLocal: (id: string) => string;
  onClose: () => void;
}

const LEVEL_LABELS: Record<string, string> = {
  elementary: "小学",
  "middle-school": "初中",
  "high-school": "高中",
};

export function CrossSubjectPanel({
  group,
  onRemoveReference,
  targetsOf,
  nameOfLocal,
  onClose,
}: CrossSubjectPanelProps) {
  const { t } = useTranslation();
  void t;
  return (
    <div
      data-testid="cross-subject-panel"
      style={{
        borderTop: "1px solid #e5e7eb",
        background: "#f9fafb",
        padding: "10px 12px",
        maxHeight: 220,
        overflowY: "auto",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
        <strong style={{ fontSize: 13 }}>
          {subjectLabel(group.subject)} 跨学科引用（{group.nodes.length}）
        </strong>
        <span style={{ fontSize: 11, color: "#6b7280", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {group.file}
        </span>
        <button
          data-testid="cross-subject-close"
          onClick={onClose}
          style={{ border: "none", background: "transparent", color: "#6b7280", cursor: "pointer", fontSize: 14 }}
          title="收起"
        >
          ×
        </button>
      </div>

      <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {group.nodes.map((n) => {
          const targets = targetsOf(n.id);
          return (
            <li
              key={n.id}
              data-testid={`cross-subject-item-${n.id}`}
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 8,
                padding: "6px 8px",
                marginBottom: 4,
                background: "#fff",
                border: "1px solid #e5e7eb",
                borderRadius: 6,
                fontSize: 12,
              }}
            >
              <span style={{ flex: 1 }}>
                <span style={{ fontWeight: 500 }}>{n.name}</span>
                <span style={{ color: "#9ca3af", marginLeft: 6 }}>
                  [{n.type === "skill" ? "技能" : n.type === "experience" ? "经验" : "概念"}
                  {n.level ? ` · ${LEVEL_LABELS[n.level] ?? n.level}` : ""}]
                </span>
                {targets.length > 0 && (
                  <div style={{ color: "#6b7280", marginTop: 2 }}>
                    → {targets.map(nameOfLocal).join("、")}
                  </div>
                )}
              </span>
              <button
                data-testid={`cross-subject-remove-${n.id}`}
                onClick={() => {
                  for (const local of targets) onRemoveReference(n.id, local);
                }}
                disabled={targets.length === 0}
                style={{
                  border: "1px solid #e5e7eb",
                  background: targets.length === 0 ? "#f3f4f6" : "#fff",
                  color: targets.length === 0 ? "#9ca3af" : "#b91c1c",
                  borderRadius: 4,
                  padding: "2px 8px",
                  cursor: targets.length === 0 ? "default" : "pointer",
                  fontSize: 11,
                }}
              >
                移除引用
              </button>
            </li>
          );
        })}
      </ul>

      <div style={{ fontSize: 11, color: "#9ca3af", marginTop: 6 }}>
        跨学科边保存在**当前打开的文件**里（依赖方所在文件）；被引用的节点仍属于 {subjectLabel(group.subject)} 图。
      </div>
    </div>
  );
}
