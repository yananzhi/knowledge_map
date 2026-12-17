/**
 * 页面文件名的单一事实来源（写侧 / 探针侧 / 路由侧共用）。
 *
 * 为什么单独抽出来：页面路由 `routes/pages.ts` 用 `ROOT_FILE_NAME_REGEX` 决定"这个文件名能不能
 * 通过 URL 打开"，而"认领孤儿页"这个动作必须只接受**真正打得开**的文件名——否则认领进来的
 * 页面会 400（历史上 `x.html.html` 双后缀就是这么把节点搞成打不开的，见 path-guard 注释）。
 * 两边各写一份正则早晚分叉，故此处是唯一定义，路由 import 它。
 */

/** 顶层页面 basename 的合法形态：字母数字下划线连字符 + 单点 + 扩展名。 */
export const PAGE_BASENAME_REGEX = /^[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/;

/** 文件名能否被 `/api/pages/:userId/:nodeId/:fileName` 正常服务。 */
export function isReachablePageFilename(filename: string): boolean {
  return PAGE_BASENAME_REGEX.test(filename);
}
