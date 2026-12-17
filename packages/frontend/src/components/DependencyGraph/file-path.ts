/**
 * 打开面板的路径工具（纯函数，可单测）。
 * 编辑器用 (root, 相对路径) 定位文件；这里只做字符串处理，不碰文件系统。
 */

/** 拼绝对显示路径：根 + 相对路径（用 / 连接，Windows 盘符原样）。 */
export function joinDisplayPath(rootPath: string, rel: string): string {
  const base = rootPath.replace(/[\\/]+$/, "");
  if (!rel) return base;
  const cleaned = rel.replace(/^[\\/]+/, "");
  const sep = base.includes("\\") ? "\\" : "/";
  return `${base}${sep}${cleaned.replace(/\//g, sep)}`;
}

/** 相对路径的父目录（顶层返回 ""）。 */
export function parentDir(rel: string): string {
  const idx = rel.lastIndexOf("/");
  return idx < 0 ? "" : rel.slice(0, idx);
}

/** 相对路径的最后一段（显示用）。 */
export function baseName(rel: string): string {
  const idx = rel.lastIndexOf("/");
  return idx < 0 ? rel : rel.slice(idx + 1);
}

/** 面包屑：根 + 逐级目录，元素为 {label, rel}。 */
export function breadcrumb(rootLabel: string, rel: string): Array<{ label: string; rel: string }> {
  const out = [{ label: rootLabel, rel: "" }];
  if (!rel) return out;
  const parts = rel.split("/").filter(Boolean);
  let acc = "";
  for (const p of parts) {
    acc = acc ? `${acc}/${p}` : p;
    out.push({ label: p, rel: acc });
  }
  return out;
}
