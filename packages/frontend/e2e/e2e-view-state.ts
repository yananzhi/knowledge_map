/**
 * e2e 前置：把某个用户的「当前会话视图状态」压回地图视图。
 *
 * 背景（2026-10-15 定位）：view-state.json 会持久化每个会话最后看过的页面 tab
 * （`lastPage` + `activeTabId`），App 载入/跨端同步时会恢复它。而
 * `DesktopLayout.tsx` 在 `activeTabId !== "map"` 时把地图容器设为 `display:none`。
 *
 * e2e 跑在**持久化的用户数据**上（`default` / `e2einsert3` ...），只要上一次运行或
 * 开发者本人停在某个页面 tab，依赖「地图可见」的用例就会失败在
 * `input[data-testid="node-edit-input"]` 可见性上——输入框其实已正确挂载，
 * 只是所在的地图容器被藏了。表现是随机失败（恢复是异步的，存在竞态）。
 *
 * 这里用纯 API 复位（不直接改用户数据文件）：把该用户**所有会话**的视图包压回地图视图，
 * 语义等价于「用户最后停在智图视图」。
 */

const BASE = "http://localhost:5173";

export async function resetViewStateToMap(userId: string): Promise<void> {
  const api = `${BASE}/api/view-state/${encodeURIComponent(userId)}`;
  let sessionIds: string[] = [];
  let activeSessionId: string | undefined;
  try {
    const res = await fetch(api);
    if (!res.ok) return;
    const body = (await res.json()) as {
      viewState?: { activeSessionId?: string; bySession?: Record<string, unknown> };
    };
    activeSessionId = body.viewState?.activeSessionId;
    sessionIds = Object.keys(body.viewState?.bySession ?? {});
  } catch {
    return; // 后端没起时不要打断用例自身的报错路径
  }

  // 复位**所有**会话，不只当前会话：App 运行期间还会周期性拉取远端视图包并按 LWW 应用，
  // 只改当前会话时，其它会话残留的 lastPage 随时可能被同步应用、把地图重新藏起来
  // （实测：Insert 后约 2.6s 地图被切走）。activeSessionId 指向的会话可能还没进
  // bySession（新用户是空指针），一并补上。
  const targets = new Set<string>(sessionIds);
  if (activeSessionId) targets.add(activeSessionId);
  if (targets.size === 0) return;

  for (const sessionId of targets) {
    try {
      await fetch(api, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientId: "e2e-reset",
          sessionView: {
            sessionId,
            selectedNodeId: null,
            lastPage: null,
            activeTabId: "map",
          },
        }),
      });
    } catch {
      // 单个会话复位失败不致命：用例仍会按原样跑，失败信息里能看到真实原因
    }
  }
}
