/**
 * Zod / JSON schema definitions for agent tools.
 *
 * Pure schema declarations — no IO, no business logic. Extracted from
 * `tools.ts` to keep that file focused on tool `execute` implementations.
 *
 * Each tool typically has a pair:
 *   - `xxxInputSchema` — `jsonSchema({...})` descriptor handed to the LLM
 *     (AI SDK v6 workaround: passed via the `inputSchema` key directly).
 *   - `xxxArgsSchema`  — `z.object({...})` used for runtime arg validation
 *     inside the tool's `execute` function.
 *
 * `LEVEL_ENUM` / `STATUS_ENUM` are shared enum constants consumed only by
 * these schemas, so they live here too.
 */
import { jsonSchema } from "ai";
import { z } from "zod";
import { GENERIC_NODE_TYPE_VALUES } from "@knowledge-world/shared";

// ---------------------------------------------------------------------------
// Shared enum constants
// ---------------------------------------------------------------------------

export const LEVEL_ENUM = ["primary", "middle", "high", "college", "general"] as const;
export const STATUS_ENUM = ["unvisited", "mastered", "need_review"] as const;

// ---------------------------------------------------------------------------
// JSON Schemas for LLM (AI SDK v6 workaround: use inputSchema key directly)
// ---------------------------------------------------------------------------

export const createNodeInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "节点英文ID，只能小写字母和连字符，每段可含数字但必须字母开头。如 math-fraction、grade4-vocab、math2。禁止大写/下划线/纯数字开头" },
    node_label: { type: "string" as const, description: "节点中文名，如 分数、分数加减练习" },
    parent_id: { type: "string" as const, description: "父节点ID，如 math。根级学科用 'root'" },
    node_type: { type: "string" as const, enum: GENERIC_NODE_TYPE_VALUES, description: "节点类型：knowledge=组织/概念(默认)，page:intro=介绍页，page:exercise=练习页，page:review=复习页，page:quiz=测验页，page:reference=参考资料页，page:other=其他页面。注意：page:wrongbook由系统自动创建，禁止通过此工具生成" },
    level: { type: "string" as const, enum: LEVEL_ENUM, description: "学段：primary=小学，middle=初中，high=高中，college=大学，general=通用。默认general" },
    grade: { type: "string" as const, description: "具体年级，如 '7'、'大一'" },
    tags: { type: "array" as const, items: { type: "string" as const }, description: "自由标签，如 ['加减法', '考试重点']" },
    html: { type: "string" as const, description: "HTML body片段（可选）。传入则创建页面型节点，框架自动包裹为完整HTML" },
    html_filename: { type: "string" as const, description: "HTML文件名（语义化），如 fraction-exercise。不要带 .html 后缀，系统会自动添加。仅当html非空时有效，新建节点可省略（默认 = node_id）" },
    prerequisite_names: { type: "array" as const, items: { type: "string" as const }, description: "前置知识点名（可选，最多10个）。已存在的同名节点会自动以软链接挂为本节点的子节点（前置引用）；不存在的英文名会自动新建普通节点；中文名因无法派生合法ID会被跳过。单层，不递归" },
  },
  required: ["node_id", "node_label", "parent_id"],
  additionalProperties: false,
});

export const createNodeArgsSchema = z.object({
  node_id: z.string(),
  node_label: z.string(),
  parent_id: z.string(),
  node_type: z.enum(GENERIC_NODE_TYPE_VALUES).optional(),
  level: z.enum(LEVEL_ENUM).optional(),
  grade: z.string().optional(),
  tags: z.array(z.string()).optional(),
  html: z.string().optional(),
  html_filename: z.string().optional(),
  prerequisite_names: z.array(z.string()).optional(),
});

export const updateMasteryInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "知识节点ID" },
    mastery: { type: "string" as const, description: "自然语言描述学到什么程度，如 '能做简单分数加减，未学乘除'" },
    last_topic: { type: "string" as const, description: "最近学习的内容摘要，如 '分数通分与约分'" },
  },
  required: ["node_id"],
  additionalProperties: false,
});

export const updateMasteryArgsSchema = z.object({
  node_id: z.string(),
  mastery: z.string().optional(),
  last_topic: z.string().optional(),
});

export const getNodeInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "要查询的节点ID" },
    include_html: { type: "boolean" as const, description: "是否返回主HTML文件的body内容，默认false。大文件(>20KB)会自动替换为DOM骨架摘要，不返回截断HTML——此时用 search_html 定位代码" },
    include_structure: { type: "boolean" as const, description: "是否返回HTML的DOM骨架摘要（与include_html互斥）。大文件修复时先看骨架了解页面结构，再用search_html定位代码" },
  },
  required: ["node_id"],
  additionalProperties: false,
});

export const getNodeArgsSchema = z.object({
  node_id: z.string(),
  include_html: z.boolean().optional(),
  include_structure: z.boolean().optional(),
}).refine(data => !(data.include_html && data.include_structure), {
  message: "include_html 和 include_structure 互斥，不能同时为 true",
});

// search_html schemas
export const searchHtmlInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "节点ID" },
    query: { type: "string" as const, description: "搜索关键词或代码片段" },
    filename: { type: "string" as const, description: "HTML 文件名（默认主HTML，viz文件用 viz/xxx.html 格式）" },
    context_lines: { type: "number" as const, description: "上下文行数（默认5，上限10）" },
    case_sensitive: { type: "boolean" as const, description: "是否区分大小写（默认false）" },
    max_matches: { type: "number" as const, description: "最大返回匹配数（默认5，上限20）" },
  },
  required: ["node_id", "query"],
  additionalProperties: false,
});

export const searchHtmlArgsSchema = z.object({
  node_id: z.string(),
  query: z.string(),
  filename: z.string().optional(),
  context_lines: z.number().int().min(0).max(10).optional(),
  case_sensitive: z.boolean().optional(),
  max_matches: z.number().int().min(1).max(20).optional(),
});

// read_html_range schemas
export const readHtmlRangeInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "节点ID" },
    start_line: { type: "number" as const, description: "起始行号（从1开始）" },
    end_line: { type: "number" as const, description: "结束行号" },
    filename: { type: "string" as const, description: "HTML 文件名（默认主HTML，viz文件用 viz/xxx.html 格式）" },
  },
  required: ["node_id", "start_line", "end_line"],
  additionalProperties: false,
});

export const readHtmlRangeArgsSchema = z.object({
  node_id: z.string(),
  start_line: z.number().int().min(1),
  end_line: z.number().int().min(1),
  filename: z.string().optional(),
});

export const updateStatusInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "知识节点ID" },
    new_status: { type: "string" as const, enum: STATUS_ENUM, description: "新状态" },
  },
  required: ["node_id", "new_status"],
  additionalProperties: false,
});

export const updateStatusArgsSchema = z.object({
  node_id: z.string(),
  new_status: z.enum(STATUS_ENUM),
});

// edit_html schemas (extracted from execute for consistency with other tools)
export const editHtmlArgsSchema = z.object({
  node_id: z.string(),
  filename: z.string().optional(),
  old_string: z.string(),
  new_string: z.string(),
  replace_all: z.boolean().optional(),
});

export const searchNodesInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    label_contains: { type: "string" as const, description: "按名称模糊搜索" },
    status: { type: "string" as const, enum: STATUS_ENUM, description: "按状态筛选" },
    tags: { type: "array" as const, items: { type: "string" as const }, description: "按标签筛选（匹配任一）" },
    level: { type: "string" as const, enum: LEVEL_ENUM, description: "按学段筛选" },
    parent_id: { type: "string" as const, description: "按父节点筛选" },
    has_html: { type: "boolean" as const, description: "筛选有/无HTML页面的节点" },
    node_type: { type: "string" as const, description: "按节点类型筛选，如 knowledge、page:intro、page:exercise。传入 page: 匹配所有页面子类型" },
    limit: { type: "number" as const, description: "最大返回数量，默认20" },
  },
  required: [],
  additionalProperties: false,
});

export const searchNodesArgsSchema = z.object({
  label_contains: z.string().optional(),
  status: z.enum(STATUS_ENUM).optional(),
  tags: z.array(z.string()).optional(),
  level: z.enum(LEVEL_ENUM).optional(),
  parent_id: z.string().optional(),
  has_html: z.boolean().optional(),
  node_type: z.string().optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

// search_content schemas（跨节点正文检索：mode 固定 all、Top 8 固定，不暴露旋钮）
export const searchContentInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    query: { type: "string" as const, description: "正文内容关键词，如 通分、分数运算。不知道节点名、只记得内容时用" },
  },
  required: ["query"],
  additionalProperties: false,
});

export const searchContentArgsSchema = z.object({
  query: z.string().min(1),
});

// get_learning_prerequisites schemas（内置依赖树查询：前置必须由本工具给出，不许 LLM 猜）
export const getLearningPrerequisitesInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    concept: {
      type: "string" as const,
      description: "要学的知识点名称或 ID，如 分数除法、math.ms.fraction-div。名称不确定时先调 search_knowledge 消歧",
    },
    depth: {
      type: "number" as const,
      description: '递归层数（1=只查直接前置，默认 3，最大 10）。想知道「从哪开始补」用 3-5',
    },
    include_helpful: {
      type: "boolean" as const,
      description: "是否包含「有帮助但非必需」的前置（默认 false，只返回必须掌握的）",
    },
  },
  required: ["concept"],
  additionalProperties: false,
});

export const getLearningPrerequisitesArgsSchema = z.object({
  concept: z.string().min(1),
  depth: z.number().int().min(1).max(10).optional(),
  include_helpful: z.boolean().optional(),
});

// search_knowledge schemas（在内置依赖树里按名字/ID 找节点，用于消歧）
export const searchKnowledgeInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    query: {
      type: "string" as const,
      description: "知识点名称或 ID 片段，如 分数、division",
    },
  },
  required: ["query"],
  additionalProperties: false,
});

export const searchKnowledgeArgsSchema = z.object({
  query: z.string().min(1),
});

export const recordProgressInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "知识节点ID" },
    action: { type: "string" as const, enum: ["start_learn", "complete_page", "quiz_result", "review"], description: "动作类型" },
    detail: { type: "string" as const, description: "动作详情" },
    score: { type: "number" as const, description: "测验分数0-100" },
  },
  required: ["node_id", "action"],
  additionalProperties: false,
});

export const recordProgressArgsSchema = z.object({
  node_id: z.string(),
  action: z.enum(["start_learn", "complete_page", "quiz_result", "review"]),
  detail: z.string().optional(),
  score: z.number().min(0).max(100).optional(),
});

export const moveNodeInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "要移动的节点ID" },
    new_parent_id: { type: "string" as const, description: "新的父节点ID" },
  },
  required: ["node_id", "new_parent_id"],
  additionalProperties: false,
});

export const moveNodeArgsSchema = z.object({
  node_id: z.string(),
  new_parent_id: z.string(),
});

export const addRelationInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    source_id: { type: "string" as const, description: "第一个节点ID" },
    target_id: { type: "string" as const, description: "第二个节点ID" },
  },
  required: ["source_id", "target_id"],
  additionalProperties: false,
});

export const addRelationArgsSchema = z.object({
  source_id: z.string(),
  target_id: z.string(),
});

export const deleteNodeInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "要删除的节点ID（必须是叶子节点）。删软链接只删自身；删有前置引用的真节点会先返回引用清单，确认后带 force 重试才会连带删除（force 可传 true=连带当前全部，或传确认过的 linkId 数组；间隙新增的引用会触发二次确认）" },
    force: {
      type: ["boolean", "array"] as unknown as "boolean",
      items: { type: "string" as const },
      description: "连带删除确认。true=连带当前全部引用；数组=只连带名单内的引用（必须覆盖当前全部，否则返回差量再确认）",
    },
  },
  required: ["node_id"],
  additionalProperties: false,
});

export const deleteNodeArgsSchema = z.object({
  node_id: z.string(),
  force: z.union([z.boolean(), z.array(z.string())]).optional(),
  /** 后台交接执行器注入；模型不直接控制此标识。 */
  operation_id: z.string().min(1).optional(),
});

export const createLinkNodeInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    parent_id: { type: "string" as const, description: "挂载的父节点ID（前置引用作为该节点的子节点）。根级用 'root'" },
    target_id: { type: "string" as const, description: "指向的真节点ID（必须已存在且为真节点，不能是软链接）" },
    label: { type: "string" as const, description: "软链接别名（默认拷贝目标节点名）。如 前置：密度" },
    link_id: { type: "string" as const, description: "软链接ID（可选）。缺省服务端派生 {target_id}-link（冲突递增 -n2）。须符合节点ID格式" },
  },
  required: ["parent_id", "target_id"],
  additionalProperties: false,
});

export const createLinkNodeArgsSchema = z.object({
  parent_id: z.string(),
  target_id: z.string(),
  label: z.string().optional(),
  link_id: z.string().optional(),
});

export const updateNodeInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "知识节点ID" },
    label: { type: "string" as const, description: "新的中文显示名称" },
    level: { type: "string" as const, enum: LEVEL_ENUM, description: "学段" },
    grade: { type: "string" as const, description: "具体年级，传空字符串清除" },
    add_tags: { type: "array" as const, items: { type: "string" as const }, description: "要添加的标签" },
    remove_tags: { type: "array" as const, items: { type: "string" as const }, description: "要移除的标签" },
    node_type: { type: "string" as const, enum: GENERIC_NODE_TYPE_VALUES, description: "修改节点类型，如将 knowledge 改为 page:intro" },
    html: { type: "string" as const, description: "HTML body片段。传入则为该节点创建/更新HTML文件" },
    html_filename: { type: "string" as const, description: "HTML文件名（语义化），不要带 .html 后缀，系统会自动添加。**更新已有页面时必须传该页面现有的文件名**（否则请留空）；留空 = 原地更新节点当前显示的那个页面，不会新增文件。传一个不同的名字会新增页面，且若新名字会成为显示页面（等于节点ID，或磁盘字母序排在当前显示页之前），操作会被拒绝——确实要切换显示页面时请传 switch_display_page=true" },
    switch_display_page: { type: "boolean" as const, description: "仅在确实要让本次写入的页面成为节点显示页面（会换掉用户当前看到的页面）时传 true，默认 false" },
    viz_refs: {
      type: "array" as const,
      items: {
        type: "object" as const,
        properties: {
          viz_id: { type: "string" as const },
          title: { type: "string" as const },
          url: { type: "string" as const },
        },
        required: ["viz_id", "title", "url"],
      },
      description: "可视化引用列表（多步生成时提供），提供则用 iframe 嵌入替换 animation-container",
    },
  },
  required: ["node_id"],
  additionalProperties: false,
});

export const updateNodeArgsSchema = z.object({
  node_id: z.string(),
  label: z.string().optional(),
  level: z.enum(LEVEL_ENUM).optional(),
  grade: z.string().optional(),
  add_tags: z.array(z.string()).optional(),
  remove_tags: z.array(z.string()).optional(),
  node_type: z.enum(GENERIC_NODE_TYPE_VALUES).optional(),
  html: z.string().optional(),
  html_filename: z.string().optional(),
  switch_display_page: z.boolean().optional(),
  viz_refs: z.array(z.object({ viz_id: z.string(), title: z.string(), url: z.string() })).optional(),
});

// ---------------------------------------------------------------------------
// Multi-step intro tool schemas
// ---------------------------------------------------------------------------

export const planIntroPageInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "介绍页节点ID，只能小写字母和连字符，每段可含数字但必须字母开头" },
    knowledge_desc: { type: "string" as const, description: "知识点描述，包括核心概念、定律、生活实例等" },
  },
  required: ["node_id", "knowledge_desc"],
  additionalProperties: false,
});

export const exploreHtmlInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "节点ID" },
    task: { type: "string" as const, description: "语义描述任务，如'筷子转折点动画的代码在哪'" },
    filename: { type: "string" as const, description: "HTML 文件名（默认主HTML，viz文件用 viz/xxx.html 格式）" },
    thoroughness: { type: "string" as const, enum: ["quick", "medium", "very thorough"], description: "探索深度（默认 medium）" },
  },
  required: ["node_id", "task"],
  additionalProperties: false,
});

export const exploreHtmlArgsSchema = z.object({
  node_id: z.string(),
  task: z.string(),
  filename: z.string().optional(),
  thoroughness: z.enum(["quick", "medium", "very thorough"]).optional(),
});

export const reviewAnimationInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "要审核的节点ID" },
    problem: { type: "string" as const, description: "问题描述，如'筷子折射动画不显示'、'练习题提交按钮没反应'" },
    filename: { type: "string" as const, description: "HTML 文件名（默认主HTML）" },
    review_type: { type: "string" as const, enum: ["animation", "quiz", "full-page"], description: "审查类型（默认 full-page）" },
  },
  required: ["node_id", "problem"],
  additionalProperties: false,
});

export const reviewAnimationArgsSchema = z.object({
  node_id: z.string(),
  problem: z.string(),
  filename: z.string().optional(),
  review_type: z.enum(["animation", "quiz", "full-page"]).optional(),
});

// review_page schemas (P2: 通用子 Agent + review-v2；顶替 review_animation 的注册位)
export const reviewPageInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "要审核的节点ID" },
    problem: { type: "string" as const, description: "问题描述，尽量具体（如'筷子折射动画的光源不移动'）" },
    filename: { type: "string" as const, description: "HTML 文件名（默认主HTML）" },
    focus: { type: "string" as const, enum: ["diagram", "latex", "visual", "all"], description: "审核焦点（默认 all：先 fast-path 再按需深审）" },
  },
  required: ["node_id", "problem"],
  additionalProperties: false,
});

export const reviewPageArgsSchema = z.object({
  node_id: z.string(),
  problem: z.string(),
  filename: z.string().optional(),
  focus: z.enum(["diagram", "latex", "visual", "all"]).optional(),
});

export const planIntroPageArgsSchema = z.object({
  node_id: z.string(),
  knowledge_desc: z.string(),
});

export const generateVizInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "介绍页节点ID" },
    viz_id: { type: "string" as const, description: "可视化标识，只能小写字母和连字符，每段可含数字但必须字母开头，如 reflection-demo" },
    title: { type: "string" as const, description: "可视化标题" },
    description: { type: "string" as const, description: "详细描述：表达什么概念、交互方式、视觉效果" },
  },
  required: ["node_id", "viz_id", "title", "description"],
  additionalProperties: false,
});

export const generateVizArgsSchema = z.object({
  node_id: z.string(),
  viz_id: z.string(),
  title: z.string(),
  description: z.string(),
});

export const createIntroPageInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "介绍页节点ID" },
    node_label: { type: "string" as const, description: "节点中文名" },
    parent_id: { type: "string" as const, description: "父节点ID" },
    plan: { type: "string" as const, description: "页面结构规划文本（plan_intro_page 的输出）" },
    viz_refs: {
      type: "array" as const,
      items: {
        type: "object" as const,
        properties: {
          viz_id: { type: "string" as const },
          title: { type: "string" as const },
          url: { type: "string" as const },
        },
        required: ["viz_id", "title", "url"],
      },
      description: "可视化引用列表，每个包含 viz_id、title、url",
    },
    html: { type: "string" as const, description: "HTML body 片段（文字内容，可视化位置用 <div class=\"animation-container\"></div> 标记）" },
    html_filename: { type: "string" as const, description: "HTML 文件名（语义化），不要带 .html 后缀，系统会自动添加。默认用 node_id" },
  },
  required: ["node_id", "node_label", "parent_id", "plan", "viz_refs", "html"],
  additionalProperties: false,
});

export const createIntroPageArgsSchema = z.object({
  node_id: z.string(),
  node_label: z.string(),
  parent_id: z.string(),
  plan: z.string(),
  viz_refs: z.array(z.object({ viz_id: z.string(), title: z.string(), url: z.string() })),
  html: z.string(),
  html_filename: z.string().optional(),
});
