import { ShareZipManifestSchema, type ShareZipManifest, CURRENT_DATA_VERSION } from "@knowledge-world/shared";

/** Current ZIP manifest format version. */
const CURRENT_FORMAT_VERSION = 4;

type ManifestMigrator = (data: unknown) => unknown;

const migrators: Record<number, ManifestMigrator> = {
  /**
   * v1 → v2：引入包类型标记 `kind`。
   * v1 时代没有"计划包"概念，所有 v1 包一律按纯子树解析；缺 `kind` 的输入在这里显式补上，
   * 使后续 schema 校验/分支判断只面对一个确定值（而不是"字段暂缺"的第三种状态）。
   * `format_version` 写在展开之后，保证迁移结果一定标注到当前版本。
   */
  1: (data) => ({ kind: "subtree", ...(data as Record<string, unknown>), format_version: 2 }),
  // v3 shared packages clear learner-specific node guidance; imports sanitize older packages too.
  2: (data) => ({ ...(data as Record<string, unknown>), format_version: 3 }),
  // v4 adds the note package manifest. Older packages carry no note bodies.
  3: (data) => ({ ...(data as Record<string, unknown>), format_version: 4, notes: [] }),
};

/** Parse and upgrade a raw ZIP manifest to the current format version. */
export function upgradeManifest(raw: unknown): ShareZipManifest {
  const rawVersion: unknown = typeof raw === "object" && raw !== null && "format_version" in raw
    ? (raw as { format_version: unknown }).format_version
    : 1;
  // 非数字的 format_version（如字符串 "1"）绝不能进入迁移循环：循环以 v 作对象键，
  // migrators["1"] 与 migrators[1] 是同一个键，会把非法版本"洗"成合法数字，绕过 schema 的 z.number() 校验。
  // 这类输入直接交给 schema 拒绝（字段缺失时 rawVersion=1，属数字，不会走此分支）。
  if (typeof rawVersion !== "number") {
    return ShareZipManifestSchema.parse(raw);
  }
  const v = rawVersion;
  if (v > CURRENT_FORMAT_VERSION) {
    throw new Error(
      `manifest format_version ${v} not supported, upgrade required (current: ${CURRENT_FORMAT_VERSION})`,
    );
  }
  // 数据版本门与格式版本门同位置：直调 upgradeManifest 的调用方（含路由 kind 嗅探）
  // 同样看得到拒绝，不再分裂在 parse 系的第二层。中文提示由路由 classifier 统一转。
  const rawDataVersion: unknown = typeof raw === "object" && raw !== null && "data_version" in raw
    ? (raw as { data_version: unknown }).data_version
    : 1;
  if (typeof rawDataVersion === "number" && rawDataVersion > CURRENT_DATA_VERSION) {
    throw new Error(
      `manifest data_version ${rawDataVersion} not supported, upgrade required (current: ${CURRENT_DATA_VERSION})`,
    );
  }
  let data = raw;
  for (let i = v; i < CURRENT_FORMAT_VERSION; i++) {
    const migrator = migrators[i];
    if (!migrator) throw new Error(`missing manifest migrator v${i}→v${i + 1}`);
    data = migrator(data);
  }
  return ShareZipManifestSchema.parse(data);
}

export { CURRENT_FORMAT_VERSION };
