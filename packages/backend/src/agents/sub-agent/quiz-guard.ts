/**
 * quiz-guard.ts — 方案C守卫：阻止子 agent 在 <body> <script> 中覆盖考试核心函数。
 *
 * 从 review-animation-agent.ts 搬出（S4 收编）。核心函数（checkAnswers/evaluateAnswers/
 * submitAnswers/getAnswers/postToHost）由 buildHtmlDocument 注入 <head>，是 LLM 评估通道
 * （evaluateAnswers → postToHost → 后端评估 → 记错题/更新掌握度/联动节点状态）。
 * 若子 agent 在 <body> 末尾追加 <script> 覆盖这些函数，会破坏评估流程。
 *
 * 守卫在任何写 HTML 的子 agent（review/page-gen/animation-gen）的 edit_html 工具里调用：
 * 编辑后检测 body 是否引入覆盖模式，是则拒绝编辑。
 *
 * 纯函数模块，便于跨 spec import + 单测。
 */

/** 核心函数名：禁止在 <body> <script> 块中重新定义 */
export const PROTECTED_FUNCTION_NAMES = [
  "checkAnswers",
  "evaluateAnswers",
  "submitAnswers",
  "getAnswers",
  "postToHost",
  "clearQuizState",
] as const;

/** 覆盖模式正则：function 声明 / var-let-const 赋值 / window.xxx 赋值 */
const PROTECTED_FUNCTION_OVERRIDE_PATTERNS: RegExp[] = [...PROTECTED_FUNCTION_NAMES].map(name =>
  new RegExp(
    // function declaration | var/let/const declaration | window.xxx assignment
    `\\bfunction\\s+${name}\\s*\\(|` +
    `\\b(?:var|let|const)\\s+${name}\\s*=\\s*function\\s*\\(|` +
    `\\bwindow\\.${name}\\s*=\\s*function\\s*\\(|` +
    `\\bwindow\\.${name}\\s*=\\s*\\b`,
    "m"
  )
);

/** Quiz/exercise 节点类型，触发守卫 */
export const QUIZ_NODE_TYPES = ["page:quiz", "page:exercise"] as const;

/**
 * data-q-id 属性匹配：只认标签内的属性写法（防正文提及文字误报）。
 *
 * 写法细节（均为线上/评审实测用例锁定）：
 *  · 属性名大小写不敏感（HTML 属性名不敏感，运行时 querySelector('[data-q-id]') 照样命中大写写法）；
 *  · 属性前必须空白分隔（防 `my-data-q-id` 这类长属性名误命中——运行时它不是 data-q-id）；
 *  · 值允许双引号/单引号/无引号（均为合法 HTML），但空值不算题（框架 getAttribute 取到空串收集不到题）；
 *  · 标签扫描跳过引号串（防 `data-explanation="3>2"` 这类值里的 `>` 提前截断标签扫描而漏数）。
 */
const QUIZ_QUESTION_ATTR_PATTERN =
  /<[a-zA-Z](?:[^>"']|"[^"]*"|'[^']*')*?[\s]data-q-id\s*=\s*("[^"]+"|'[^']+'|[^\s>"']+)/gi;

/** 计数前剔除的不可见区：HTML 注释＋ script 块内文本（零题坏页包一层注释/字符串即绕过，必须不算） */
const QUIZ_IGNORABLE_PATTERN = /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script\s*>/gi;

/** 题页正文校验结果 */
export interface QuizBodyValidation {
  readonly ok: boolean;
  readonly questionCount: number;
  readonly overridden: string[];
}

/** 判断节点类型是否为 quiz/exercise（触发守卫） */
export function isQuizNode(nodeType: string): boolean {
  return (QUIZ_NODE_TYPES as readonly string[]).includes(nodeType);
}

/** 检测 body 内容是否含 <script> 块覆盖了受保护函数。
 *  只检查 <body> 内的 <script>（buildHtmlDocument 把原始定义放 <head>，body 里的都是覆盖）。
 *  返回被覆盖的函数名列表（空数组表示无覆盖）。 */
export function detectProtectedFunctionOverrides(bodyContent: string): string[] {
  // Extract <script> blocks from body content
  // The head scripts are NOT in bodyContent (buildHtmlDocument puts them in <head>),
  // so any script block here is a body-level override.
  const scriptRegex = /<script[^>]*>([\s\S]*?)<\/script>/gi;
  const overridden: string[] = [];

  let match: RegExpExecArray | null;
  while ((match = scriptRegex.exec(bodyContent)) !== null) {
    const scriptContent = match[1];
    for (const name of PROTECTED_FUNCTION_NAMES) {
      // Skip if this function name is already detected
      if (overridden.includes(name)) continue;

      // Check all override patterns for this function name
      for (const pattern of PROTECTED_FUNCTION_OVERRIDE_PATTERNS) {
        // Only check patterns for this specific function name
        if (pattern.source.includes(name) && pattern.test(scriptContent)) {
          overridden.push(name);
          break;
        }
      }
    }
  }

  return overridden;
}

/**
 * 题页校验作用域：输入若是完整文档（带 <body>），只取 body——
 * buildHtmlDocument 注入的 head JS 里有多处 '[data-q-id]' 字符串字面量
 * 与 `function checkAnswers/evaluateAnswers` 真定义，整文档 grep/扫 script 必误报。
 * 调用方应直接传 body fragment（create_node 的 html 参数即是）。
 */
function extractQuizCheckScope(html: string): string {
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  return bodyMatch ? bodyMatch[1] : html;
}

/**
 * 题页正文题目计数。
 *
 * 只数正文里的题目元素：先取 body 作用域（防 head 字面量误报），
 * 再剔除注释与 script 块（防注释/字符串示例标签误报）。
 */
export function countQuizQuestions(bodyHtml: string): number {
  const scope = extractQuizCheckScope(bodyHtml).replace(QUIZ_IGNORABLE_PATTERN, "");
  const matches = scope.match(QUIZ_QUESTION_ATTR_PATTERN);
  return matches ? matches.length : 0;
}

/** 题页正文结构校验：题目存在性 ＋ body 未覆盖框架核心函数 */
export function validateQuizBodyHtml(bodyHtml: string): QuizBodyValidation {
  // 覆盖检测同样只看 body 作用域：整文档输入的 head 里有框架函数的真定义，
  // 不剥 head 会把"框架自己的定义"误判成"body 覆盖"（与 countQuizQuestions 对齐）。
  const scope = extractQuizCheckScope(bodyHtml);
  const overridden = detectProtectedFunctionOverrides(scope);
  const questionCount = countQuizQuestions(scope);
  return { ok: overridden.length === 0 && questionCount > 0, questionCount, overridden };
}

/** 校验失败文案（含恢复指引，各写入口共用同一措辞，模型可照此自救） */
export function describeQuizContractViolation(validation: QuizBodyValidation): string {
  const causes: string[] = [];
  if (validation.questionCount === 0) {
    causes.push("正文里一个 data-q-id 题目都没有（0 题），框架收集不到答案，判分与答题持久化都会失效");
  }
  if (validation.overridden.length > 0) {
    causes.push(`body script 覆盖了框架核心函数 [${validation.overridden.join("、")}]，会破坏评估通道`);
  }
  if (causes.length === 0) {
    // 防御：调用方只应在 !ok 时调本函数；若误传 ok 输入，文案不得退化成「失败：。」空壳。
    causes.push("校验未通过但原因不明（内部状态不自洽），请原样重试一次");
  }
  return `题页结构校验失败：${causes.join("；")}。` +
    `请按「考试/练习页面内容规范」重出（每题容器带 data-q-id="Qn"，不要自己写 localStorage 代码、不要在 body 里重定义框架函数）；` +
    `若本轮没有出题规范，先调用 activate_skill(quiz) 再建页。`;
}
