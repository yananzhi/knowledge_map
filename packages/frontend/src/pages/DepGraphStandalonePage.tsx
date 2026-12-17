import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { DependencyGraphEditor } from "../components/DependencyGraph/DependencyGraphEditor.js";

/**
 * 独立网页标签版的「内置依赖树」（路由 `/dependency-graph`）。
 *
 * 与主应用里的 Tab 版共用同一个 DependencyGraphEditor，只是外面套一层
 * 满屏容器、不挂 Layout / Tab 体系 / 设备上下文——方便在浏览器里单开
 * 一个标签编辑依赖树。走 server-main.ts 的 SPA fallback（同 /debug）。
 */
export function DepGraphStandalonePage() {
  const { t } = useTranslation();

  useEffect(() => {
    document.title = t("dependencyGraph.title");
  }, [t]);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100vh", width: "100vw", overflow: "hidden" }}>
      <DependencyGraphEditor />
    </div>
  );
}
