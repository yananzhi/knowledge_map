# 2026-06-13 — 端到端测试：search_html / explore_html 路径验证

## Context

改进后的 `toModelOutput` + `detail` 分级已通过 case 73 的真实 LLM 测试，但 Agent 直接走了 `get_node(include_structure=true)` → `edit_html` 的快路径，`search_html` / `explore_html` 完全没被调用。需要设计一个用例，**注入故障让骨架方案失效**，迫使 Agent 走 search/explore 路径，证明这些工具也能 work。

## 故障注入思路

当前 fixture 的 HTML 有语义化 ID（`id="anim-chopstick"`），骨架方案能直接告诉 LLM "这个动画叫 anim-chopstick"。如果把 ID 换成无语义的名字（如 `id="c1"`），骨架就只显示 `c1`、`c2`——LLM 不知道哪个是筷子动画，必须搜索。

具体修改：
- `id="anim-chopstick"` → `id="c1"`，所有相关 CSS/JS 同步替换
- `id="anim-snell"` → `id="c2"`
- `id="anim-total-reflect"` → `id="c3"`
- `class="chopstick-air"` → `class="sa"`，`class="chopstick-water"` → `class="sw"`
- **保留中文文本"筷子"**（让 search_html 有可搜的内容）
- 保留 `rotate(-12deg)` 作为需要修改的目标

骨架输出变化（预期）：

```
之前：├── <div id="anim-chopstick">          ← LLM 一看就知道是筷子动画
之后：├── <div id="c1">                       ← LLM 不知道 c1 是什么
```

## 用例设计

### Case 74: `74-edit-large-html-nosemantic`

**case.json**:
```json
{
  "id": "74-edit-large-html-nosemantic",
  "name": "编辑无语义ID的大HTML文件（验证search_html/explore_html路径）",
  "description": "HTML使用非语义化ID（c1/c2/c3），骨架无法帮助定位，Agent必须通过search_html或explore_html找到目标代码",
  "mode": "real",
  "steps": [
    {
      "user_message": "这个页面的折射动画有问题，水里那根棒的角度偏折太大了，帮我调小一点",
      "selected_node_id": "high-optics-geometric-refraction-intro"
    }
  ],
  "initial_data": [
    { "id": "high-optics-geometric-refraction", "label": "光的折射", "parent": "science", "status": "unvisited", "children": ["high-optics-geometric-refraction-intro"] },
    {
      "id": "high-optics-geometric-refraction-intro",
      "label": "光的折射介绍",
      "parent": "high-optics-geometric-refraction",
      "status": "need_review",
      "node_type": "page:intro",
      "html_files": ["high-optics-geometric-refraction-intro.html"],
      "html_content_file": "refraction-intro-nosemantic.html",
      "html_filename": "high-optics-geometric-refraction-intro"
    }
  ],
  "expected": {
    "tool_calls": [
      { "tool_name": "edit_html", "result": "success" }
    ]
  }
}
```

**user_message 设计要点**：
- 用"折射动画""水里那根棒"而非直接说"筷子"——让 LLM 需要推断搜索关键词
- 没提具体 ID，LLM 无法从骨架 `c1` 直接推断这就是目标

### Test 文件: `74-edit-large-html-nosemantic-real.test.ts`

核心断言：
1. `edit_html` 被调用且成功（主断言）
2. `search_html` 或 `explore_html` 被调用（证明走了搜索/探索路径）
3. HTML 文件在磁盘上被修改

### Fixture: `refraction-intro-nosemantic.html`

从 `refraction-intro-large.html` 复制后做以下替换：
- `anim-chopstick` → `c1`
- `anim-snell` → `c2`
- `anim-total-reflect` → `c3`
- `chopstick-air` → `sa`
- `chopstick-water` → `sw`
- 所有 CSS 选择器、JS querySelector 同步更新
- 保留中文文本"筷子""折射"等

## 文档更新

`docs/大文件处理设计.md` §11 后追加 §12，记录三条路径的实测结果和优先级修正。

## 文件清单

| 操作 | 文件 |
|------|------|
| 新建 | `packages/backend/src/test-cases/74-edit-large-html-nosemantic/case.json` |
| 新建 | `packages/backend/src/test-cases/74-edit-large-html-nosemantic/refraction-intro-nosemantic.html` |
| 新建 | `packages/backend/src/test-real/74-edit-large-html-nosemantic-real.test.ts` |
| 更新 | `docs/大文件处理设计.md` — §12 三条路径实测与优先级修正 |

## 验证

```bash
TEST_REAL_MODE=force-real npx node --import tsx --test src/test-real/74-edit-large-html-nosemantic-real.test.ts
```

预期 Agent 行为：
1. `get_node(include_structure=true)` — 看到 `c1`、`c2`、`c3`，不知道哪个是折射动画
2. `search_html("折射")` 或 `search_html("rotate")` — 找到代码位置
3. 或 `explore_html(task="水里那根棒的角度偏折太大了")` — 子代理定位
4. `read_html_range` — 看到完整代码
5. `edit_html` — 修改 `rotate(-12deg)`
