import fse from "fs-extra";
import path from "node:path";
import { getDirname } from "./path-helpers.js";

// All 30 test case definitions
const cases: Array<Record<string, unknown>> = [
  // ===== Category A: Simple node creation (8 cases) =====
  {
    id: "03-create-decimal-node",
    name: "用户说我想学小数 → Agent创建小数节点",
    description: "User says '我想学小数' with math selected, agent creates decimal node",
    mode: "mock",
    steps: [{ user_message: "我想学小数", selected_node_id: "math" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "math-decimal", node_label: "小数", parent_id: "math" } }] }, { text: "好的，我已经帮你创建了小数这个知识点！" }] }],
    expected: { sse_events: ["tool_call_start", "tool_call_end", "text", "done"], data: { "nodes/math-decimal/node.json": { exists: true, fields: { id: "math-decimal", label: "*not-null", parent: "math", status: "unvisited", children: "*empty" } } } }
  },
  {
    id: "04-create-equation-node",
    name: "用户说帮我创建一元一次方程 → Agent创建方程节点",
    description: "User says '帮我创建一元一次方程这个知识点' with math selected",
    mode: "mock",
    steps: [{ user_message: "帮我创建一元一次方程这个知识点", selected_node_id: "math" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "math-equation-linear", node_label: "一元一次方程", parent_id: "math" } }] }, { text: "好的，一元一次方程节点已创建！" }] }],
    expected: { sse_events: ["tool_call_start", "tool_call_end", "text", "done"], data: { "nodes/math-equation-linear/node.json": { exists: true, fields: { parent: "math", status: "unvisited", children: "*empty" } } } }
  },
  {
    id: "05-create-geometry-node",
    name: "用户说我想学几何 → Agent创建几何节点",
    description: "User says '我想学几何' with math selected",
    mode: "mock",
    steps: [{ user_message: "我想学几何", selected_node_id: "math" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "math-geometry", node_label: "几何", parent_id: "math" } }] }, { text: "几何节点已创建！" }] }],
    expected: { sse_events: ["tool_call_start", "tool_call_end", "text", "done"], data: { "nodes/math-geometry/node.json": { exists: true, fields: { parent: "math", status: "unvisited", children: "*empty" } } } }
  },
  {
    id: "06-create-poetry-node",
    name: "用户说我想学古诗 → Agent创建古诗节点",
    description: "User says '我想学古诗' with chinese selected",
    mode: "mock",
    steps: [{ user_message: "我想学古诗", selected_node_id: "chinese" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "chinese-poetry", node_label: "古诗", parent_id: "chinese" } }] }, { text: "古诗节点已创建！" }] }],
    expected: { sse_events: ["tool_call_start", "tool_call_end", "text", "done"], data: { "nodes/chinese-poetry/node.json": { exists: true, fields: { parent: "chinese", status: "unvisited", children: "*empty" } } } }
  },
  {
    id: "07-create-vocabulary-node",
    name: "用户说帮我添加英语词汇 → Agent创建词汇节点",
    description: "User says '帮我添加英语词汇知识点' with english selected",
    mode: "mock",
    steps: [{ user_message: "帮我添加英语词汇知识点", selected_node_id: "english" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "english-vocabulary", node_label: "英语词汇", parent_id: "english" } }] }, { text: "英语词汇节点已创建！" }] }],
    expected: { sse_events: ["tool_call_start", "tool_call_end", "text", "done"], data: { "nodes/english-vocabulary/node.json": { exists: true, fields: { parent: "english", status: "unvisited", children: "*empty" } } } }
  },
  {
    id: "08-create-physics-node",
    name: "用户说我想了解物理 → Agent创建物理节点",
    description: "User says '我想了解物理' with science selected",
    mode: "mock",
    steps: [{ user_message: "我想了解物理", selected_node_id: "science" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "science-physics", node_label: "物理", parent_id: "science" } }] }, { text: "物理节点已创建！" }] }],
    expected: { sse_events: ["tool_call_start", "tool_call_end", "text", "done"], data: { "nodes/science-physics/node.json": { exists: true, fields: { parent: "science", status: "unvisited", children: "*empty" } } } }
  },
  {
    id: "09-create-reading-node",
    name: "用户说我想学阅读理解 → Agent创建阅读理解节点",
    description: "User says '我想学阅读理解' with chinese selected",
    mode: "mock",
    steps: [{ user_message: "我想学阅读理解", selected_node_id: "chinese" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "chinese-reading", node_label: "阅读理解", parent_id: "chinese" } }] }, { text: "阅读理解节点已创建！" }] }],
    expected: { sse_events: ["tool_call_start", "tool_call_end", "text", "done"], data: { "nodes/chinese-reading/node.json": { exists: true, fields: { parent: "chinese", status: "unvisited", children: "*empty" } } } }
  },
  {
    id: "10-create-negative-node",
    name: "用户说帮我添加负数 → Agent创建负数节点",
    description: "User says '帮我添加负数这个知识点' with math selected",
    mode: "mock",
    steps: [{ user_message: "帮我添加负数这个知识点", selected_node_id: "math" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "math-negative", node_label: "负数", parent_id: "math" } }] }, { text: "负数节点已创建！" }] }],
    expected: { sse_events: ["tool_call_start", "tool_call_end", "text", "done"], data: { "nodes/math-negative/node.json": { exists: true, fields: { parent: "math", status: "unvisited", children: "*empty" } } } }
  },

  // ===== Category B: Page insertion (6 cases) =====
  {
    id: "11-add-fraction-page",
    name: "用户要求给分数节点添加学习内容 → Agent添加HTML页面",
    description: "User asks to add content to existing math-fraction node",
    mode: "mock",
    initial_data: [{ id: "math-fraction", label: "分数", parent: "math", status: "unvisited" }],
    steps: [{ user_message: "给分数节点加一些学习内容", selected_node_id: "math-fraction" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "update_node", args: { node_id: "math-fraction", html: "<h1>什么是分数</h1><p>分数表示部分与整体的关系...</p>", html_filename: "fraction-intro" } }] }, { text: "好的，我已经给分数节点添加了学习内容！" }] }],
    expected: { data: { "nodes/math-fraction/fraction-intro.html": { exists: true } } }
  },
  {
    id: "12-add-decimal-intro",
    name: "用户要求写小数介绍 → Agent添加HTML页面",
    description: "User asks to write a decimal introduction page",
    mode: "mock",
    initial_data: [{ id: "math-decimal", label: "小数", parent: "math", status: "unvisited" }],
    steps: [{ user_message: "帮我写一个小数的介绍", selected_node_id: "math-decimal" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "update_node", args: { node_id: "math-decimal", html: "<h1>小数介绍</h1><p>小数是十进制的一种表示方法...</p>", html_filename: "decimal-intro" } }] }, { text: "小数介绍页面已添加！" }] }],
    expected: { data: { "nodes/math-decimal/decimal-intro.html": { exists: true } } }
  },
  {
    id: "13-add-equation-exercise",
    name: "用户要求出一元一次方程练习题 → Agent添加练习页面",
    description: "User asks for equation exercises",
    mode: "mock",
    initial_data: [{ id: "math-equation-linear", label: "一元一次方程", parent: "math", status: "unvisited" }],
    steps: [{ user_message: "帮我出一道一元一次方程的练习题", selected_node_id: "math-equation-linear" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "update_node", args: { node_id: "math-equation-linear", html: "<h1>一元一次方程练习</h1><p>解方程 2x+3=7</p>", html_filename: "equation-exercise" } }] }, { text: "练习题已添加！" }] }],
    expected: { data: { "nodes/math-equation-linear/equation-exercise.html": { exists: true } } }
  },
  {
    id: "14-add-geometry-summary",
    name: "用户要求总结几何基础知识 → Agent添加总结页面",
    description: "User asks for geometry summary page",
    mode: "mock",
    initial_data: [{ id: "math-geometry", label: "几何", parent: "math", status: "unvisited" }],
    steps: [{ user_message: "帮我总结一下几何的基础知识", selected_node_id: "math-geometry" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "update_node", args: { node_id: "math-geometry", html: "<h1>几何基础知识总结</h1><p>点、线、面是几何的基本元素...</p>", html_filename: "geometry-summary" } }] }, { text: "几何总结页面已添加！" }] }],
    expected: { data: { "nodes/math-geometry/geometry-summary.html": { exists: true } } }
  },
  {
    id: "15-add-poetry-page",
    name: "用户要求给古诗添加介绍 → Agent添加页面",
    description: "User asks to add poetry introduction page",
    mode: "mock",
    initial_data: [{ id: "chinese-poetry", label: "古诗", parent: "chinese", status: "unvisited" }],
    steps: [{ user_message: "给古诗添加一些介绍", selected_node_id: "chinese-poetry" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "update_node", args: { node_id: "chinese-poetry", html: "<h1>古诗介绍</h1><p>古诗是中国传统文化的重要组成...</p>", html_filename: "poetry-intro" } }] }, { text: "古诗介绍页面已添加！" }] }],
    expected: { data: { "nodes/chinese-poetry/poetry-intro.html": { exists: true } } }
  },
  {
    id: "16-update-fraction-page",
    name: "用户要求补充分数内容 → Agent更新HTML页面",
    description: "User says the fraction intro is too simple, wants more content",
    mode: "mock",
    initial_data: [{ id: "math-fraction", label: "分数", parent: "math", status: "unvisited", html: "<h1>分数</h1><p>简单的分数介绍</p>" }],
    steps: [{ user_message: "分数的介绍太简单了，能补充内容吗", selected_node_id: "math-fraction" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "update_node", args: { node_id: "math-fraction", html: "<h1>分数详解</h1><p>分数的加减乘除...</p>", html_filename: "fraction-detail" } }] }, { text: "已补充分数内容！" }] }],
    expected: { data: { "nodes/math-fraction/fraction-detail.html": { exists: true } } }
  },

  // ===== Category C: Node + Page simultaneous creation (8 cases) =====
  {
    id: "17-learn-percentage",
    name: "用户说我想学百分数 → Agent创建节点带HTML",
    description: "User wants to learn percentages, agent creates node with intro page",
    mode: "mock",
    steps: [{ user_message: "我想学百分数", selected_node_id: "math" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "math-percentage", node_label: "百分数", parent_id: "math", html: "<h1>百分数</h1><p>百分数表示一个数是另一个数的百分之几...</p>" } }] }, { text: "百分数节点已创建，并附带了介绍页面！" }] }],
    expected: { data: { "nodes/math-percentage/node.json": { exists: true, fields: { parent: "math", status: "unvisited" } }, "nodes/math-percentage/math-percentage.html": { exists: true } } }
  },
  {
    id: "18-learn-ratio",
    name: "用户说帮我学比例 → Agent创建节点带HTML",
    description: "User wants to learn ratio",
    mode: "mock",
    steps: [{ user_message: "帮我学比例", selected_node_id: "math" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "math-ratio", node_label: "比例", parent_id: "math", html: "<h1>比例</h1><p>比例表示两个量之间的关系...</p>" } }] }, { text: "比例节点已创建！" }] }],
    expected: { data: { "nodes/math-ratio/node.json": { exists: true, fields: { parent: "math", status: "unvisited" } }, "nodes/math-ratio/math-ratio.html": { exists: true } } }
  },
  {
    id: "19-learn-tenses",
    name: "用户说我想学英语时态 → Agent创建节点带HTML",
    description: "User wants to learn English tenses",
    mode: "mock",
    steps: [{ user_message: "我想学英语时态", selected_node_id: "english" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "english-tenses", node_label: "英语时态", parent_id: "english", html: "<h1>英语时态</h1><p>英语有16种时态...</p>" } }] }, { text: "英语时态节点已创建！" }] }],
    expected: { data: { "nodes/english-tenses/node.json": { exists: true, fields: { parent: "english", status: "unvisited" } }, "nodes/english-tenses/english-tenses.html": { exists: true } } }
  },
  {
    id: "20-learn-essay",
    name: "用户说教我写作文 → Agent创建节点带HTML",
    description: "User wants to learn essay writing",
    mode: "mock",
    steps: [{ user_message: "教我写作文", selected_node_id: "chinese" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "chinese-essay", node_label: "作文", parent_id: "chinese", html: "<h1>作文写作</h1><p>写作文要注意结构...</p>" } }] }, { text: "作文节点已创建！" }] }],
    expected: { data: { "nodes/chinese-essay/node.json": { exists: true, fields: { parent: "chinese", status: "unvisited" } }, "nodes/chinese-essay/chinese-essay.html": { exists: true } } }
  },
  {
    id: "21-learn-fractions-quiz",
    name: "用户要求出分数测验 → Agent创建练习节点",
    description: "User wants a fractions quiz",
    mode: "mock",
    steps: [{ user_message: "给我出一道分数测验", selected_node_id: "math" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "math-fraction-quiz", node_label: "分数测验", parent_id: "math", html: "<h1>分数测验</h1><p>计算 1/2 + 1/3 = ?</p>" } }] }, { text: "分数测验节点已创建！" }] }],
    expected: { data: { "nodes/math-fraction-quiz/node.json": { exists: true, fields: { parent: "math", status: "unvisited" } }, "nodes/math-fraction-quiz/math-fraction-quiz.html": { exists: true } } }
  },
  {
    id: "22-learn-area-calculation",
    name: "用户说我想学面积计算 → Agent创建节点带HTML",
    description: "User wants to learn area calculation",
    mode: "mock",
    steps: [{ user_message: "我想学面积计算", selected_node_id: "math" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "math-area", node_label: "面积计算", parent_id: "math", html: "<h1>面积计算</h1><p>常见图形面积公式...</p>" } }] }, { text: "面积计算节点已创建！" }] }],
    expected: { data: { "nodes/math-area/node.json": { exists: true, fields: { parent: "math", status: "unvisited" } }, "nodes/math-area/math-area.html": { exists: true } } }
  },
  {
    id: "23-learn-grammar",
    name: "用户说帮我创建语法知识点 → Agent创建节点带HTML",
    description: "User wants to learn Chinese grammar",
    mode: "mock",
    steps: [{ user_message: "帮我创建语法知识点", selected_node_id: "chinese" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "chinese-grammar", node_label: "语法", parent_id: "chinese", html: "<h1>语法</h1><p>汉语语法基础知识...</p>" } }] }, { text: "语法节点已创建！" }] }],
    expected: { data: { "nodes/chinese-grammar/node.json": { exists: true, fields: { parent: "chinese", status: "unvisited" } }, "nodes/chinese-grammar/chinese-grammar.html": { exists: true } } }
  },
  {
    id: "24-learn-ecosystem",
    name: "用户说我想了解生态系统 → Agent创建节点带HTML",
    description: "User wants to learn about ecosystems",
    mode: "mock",
    steps: [{ user_message: "我想了解生态系统", selected_node_id: "science" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "science-ecosystem", node_label: "生态系统", parent_id: "science", html: "<h1>生态系统</h1><p>生态系统由生物和环境组成...</p>" } }] }, { text: "生态系统节点已创建！" }] }],
    expected: { data: { "nodes/science-ecosystem/node.json": { exists: true, fields: { parent: "science", status: "unvisited" } }, "nodes/science-ecosystem/science-ecosystem.html": { exists: true } } }
  },

  // ===== Category D: Complex map operations (8 cases) =====
  {
    id: "25-create-sub-subnode",
    name: "在已有分数节点下创建子节点（三级节点）",
    description: "User wants to learn fraction addition/subtraction under existing fraction node",
    mode: "mock",
    initial_data: [
      { id: "math-fraction", label: "分数", parent: "math", status: "unvisited" },
      { id: "math-geometry", label: "几何", parent: "math", status: "unvisited" }
    ],
    steps: [{ user_message: "我想学分数加减法", selected_node_id: "math-fraction" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "math-fraction-add", node_label: "分数加减法", parent_id: "math-fraction" } }] }, { text: "已在分数节点下创建分数加减法！" }] }],
    expected: { data: { "nodes/math-fraction-add/node.json": { exists: true, fields: { parent: "math-fraction", status: "unvisited" } }, "nodes/math-fraction/node.json": { fields: { children: { contains: "math-fraction-add" } } } } }
  },
  {
    id: "26-add-page-deep",
    name: "给三级节点添加练习题页面",
    description: "User wants to add exercises to a deep node",
    mode: "mock",
    initial_data: [
      { id: "math-fraction", label: "分数", parent: "math", status: "unvisited" },
      { id: "math-fraction-add", label: "分数加减法", parent: "math-fraction", status: "unvisited" }
    ],
    steps: [{ user_message: "给分数加减法加一些练习题", selected_node_id: "math-fraction-add" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "update_node", args: { node_id: "math-fraction-add", html: "<h1>分数加减法练习</h1><p>1/2 + 1/3 = ?</p>", html_filename: "fraction-add-exercise" } }] }, { text: "练习题已添加！" }] }],
    expected: { data: { "nodes/math-fraction-add/fraction-add-exercise.html": { exists: true } } }
  },
  {
    id: "27-relate-nodes",
    name: "用户说分数和小数有关系 → Agent建立关联",
    description: "User says fractions and decimals are related",
    mode: "mock",
    initial_data: [
      { id: "math-fraction", label: "分数", parent: "math", status: "unvisited" },
      { id: "math-decimal", label: "小数", parent: "math", status: "unvisited" }
    ],
    steps: [{ user_message: "分数和小数是有关系的", selected_node_id: "math-fraction" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "add_relation", args: { source_id: "math-fraction", target_id: "math-decimal" } }] }, { text: "已建立分数和小数之间的关联！" }] }],
    expected: { sse_events: ["tool_call_start", "tool_call_end", "text", "done"], data: { "nodes/math-fraction/node.json": { fields: { relations: { contains: "math-decimal" } } }, "nodes/math-decimal/node.json": { fields: { relations: { contains: "math-fraction" } } } } }
  },
  {
    id: "28-create-under-science",
    name: "在已有物理节点的情况下添加化学节点",
    description: "User wants to add chemistry under science, where physics already exists",
    mode: "mock",
    initial_data: [
      { id: "science-physics", label: "物理", parent: "science", status: "unvisited" }
    ],
    steps: [{ user_message: "在科学下面添加一个化学节点", selected_node_id: "science" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "science-chemistry", node_label: "化学", parent_id: "science" } }] }, { text: "化学节点已创建！" }] }],
    expected: { data: { "nodes/science-chemistry/node.json": { exists: true, fields: { parent: "science", status: "unvisited" } } } }
  },
  {
    id: "29-learn-sub-equation",
    name: "在方程子节点下学习具体解法",
    description: "User wants to learn equation solving under existing equation node",
    mode: "mock",
    initial_data: [
      { id: "math-equation", label: "方程", parent: "math", status: "unvisited" },
      { id: "math-equation-linear", label: "一元一次方程", parent: "math-equation", status: "unvisited" }
    ],
    steps: [{ user_message: "我想学一元一次方程的解法", selected_node_id: "math-equation-linear" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "update_node", args: { node_id: "math-equation-linear", html: "<h1>一元一次方程解法</h1><p>移项、合并同类项...</p>", html_filename: "equation-solving" } }] }, { text: "一元一次方程解法页面已添加！" }] }],
    expected: { data: { "nodes/math-equation-linear/equation-solving.html": { exists: true } } }
  },
  {
    id: "30-add-exercise-complex",
    name: "在复杂地图上给出分数应用题",
    description: "User wants a fraction word problem on a map with multiple existing nodes",
    mode: "mock",
    initial_data: [
      { id: "math-fraction", label: "分数", parent: "math", status: "unvisited", html: "<h1>分数介绍</h1><p>基础分数知识</p>", html_filename: "fraction-intro" },
      { id: "math-decimal", label: "小数", parent: "math", status: "unvisited" }
    ],
    steps: [{ user_message: "帮我出一道分数应用题", selected_node_id: "math-fraction" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "update_node", args: { node_id: "math-fraction", html: "<h1>分数应用题</h1><p>小明有3/4块蛋糕...</p>", html_filename: "fraction-word-problem" } }] }, { text: "分数应用题已添加！" }] }],
    expected: { data: { "nodes/math-fraction/fraction-word-problem.html": { exists: true } } }
  },
  {
    id: "31-learn-photosynthesis",
    name: "在已有科学子节点的情况下学习光合作用",
    description: "User wants to learn photosynthesis on a science map with existing nodes",
    mode: "mock",
    initial_data: [
      { id: "science-physics", label: "物理", parent: "science", status: "unvisited" },
      { id: "science-chemistry", label: "化学", parent: "science", status: "unvisited" }
    ],
    steps: [{ user_message: "我想了解光合作用", selected_node_id: "science" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "science-photosynthesis", node_label: "光合作用", parent_id: "science", html: "<h1>光合作用</h1><p>植物利用光能合成有机物...</p>" } }] }, { text: "光合作用节点已创建！" }] }],
    expected: { data: { "nodes/science-photosynthesis/node.json": { exists: true, fields: { parent: "science", status: "unvisited" } }, "nodes/science-photosynthesis/science-photosynthesis.html": { exists: true } } }
  },
  {
    id: "32-learn-percent-with-page",
    name: "用户明确要求学百分数并添加页面",
    description: "User explicitly asks to learn percentages AND add an intro page",
    mode: "mock",
    initial_data: [
      { id: "math-fraction", label: "分数", parent: "math", status: "unvisited" },
      { id: "math-decimal", label: "小数", parent: "math", status: "unvisited" }
    ],
    steps: [{ user_message: "我想学百分数，并且添加一个介绍页面", selected_node_id: "math" }],
    mock_responses: [{ multiRound: [{ toolCalls: [{ toolName: "create_node", args: { node_id: "math-percentage", node_label: "百分数", parent_id: "math", html: "<h1>百分数</h1><p>百分数表示一个数是另一个数的百分之几...</p>" } }] }, { text: "百分数节点和介绍页面已创建！" }] }],
    expected: { data: { "nodes/math-percentage/node.json": { exists: true, fields: { parent: "math", status: "unvisited" } }, "nodes/math-percentage/math-percentage.html": { exists: true } } }
  },
];

// Write each case.json to its directory
const baseDir = path.join(
  getDirname(import.meta.url),
  "..",
  "test-cases",
);

for (const c of cases) {
  const caseDir = path.join(baseDir, c.id as string);
  await fse.ensureDir(caseDir);
  await fse.writeJson(path.join(caseDir, "case.json"), c, { spaces: 2 });
  console.log(`Created ${c.id}/case.json`);
}

console.log(`\nDone: ${cases.length} cases created`);
