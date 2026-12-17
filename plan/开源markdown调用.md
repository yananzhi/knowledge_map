TypeScript 开发的开源 Markdown 所见即所得编辑器资源
Vditor   https://github.com/Vanessa219/vditor?spm=5176.28103460.0.0.49572988AyPquc
Vditor 在线链接
Jodit
Jodit 在线链接
Milkdown
Milkdown 在线链接
AiMarkT
AiMarkT 在线链接
markdown-exit
markdown-exit 在线链接
TOAST UI Editor
TOAST UI Editor 在线链接
Tiptap
Tiptap 在线链接
Muya
Muya 在线链接
BlockNote   https://github.com/TypeCellOS/BlockNote
BlockNote 在线链接（官网含 live playground：https://www.blocknotejs.org）

备注（2026-12-11 调研补充）：BlockNote 列为首选备用方案。依据：开源项目 DeepTutor（HKUDS，Agent 式 AI 家教，Python+Next.js）的 Learning Notebook 生产环境在用，版本 0.56.0（@blocknote/core + @blocknote/react），底层 TipTap 3 + ProseMirror，Notion 式块编辑。用 BlockNoteViewRaw 无头模式自接工具条；自定义块机制成熟（对方用它做了公式块/剪藏块/学习块/页面内链/行内公式）；原生 block⇄markdown 双向转换。注意：0.x 版本 API 偶有 breaking change（对方锁定 0.56.0）；包体积含整套 TipTap；复杂 schema 有 ProseMirror 心智成本。轻量场景可只用其 markdown 导入+默认块。