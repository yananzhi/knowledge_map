/**
 * Quiz question extraction utilities.
 *
 * Extracts structured question data from raw quiz HTML,
 * replacing the broken `quizHtml.slice(0, 8000)` truncation
 * that cuts off all question content when <head> is large.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ExtractedQuestion {
  /** Question ID from data-q-id (e.g. "Q1") */
  question_ref: string;
  /** Question type determined from input elements */
  question_type: "radio" | "checkbox" | "text" | "textarea";
  /** Question text from h3/h2 tag, with LaTeX preserved */
  question_text: string;
  /** Answer key from data-answer (null if absent = AI-graded) */
  answer_key: string | null;
  /** Knowledge concepts from data-concepts (comma-separated) */
  concepts: string[];
  /** Explanation from data-explanation (null if absent) */
  explanation: string | null;
  /** For radio/checkbox: option labels like ["A. 1.1", "B. 1.2"] */
  options: string[];
  /** For text/textarea: placeholder text */
  placeholder: string | null;
}

// ---------------------------------------------------------------------------
// extractQuizQuestions — pure function
// ---------------------------------------------------------------------------

/**
 * Extract structured question data from raw quiz HTML.
 *
 * Strategy:
 * 1. Extract <body> content (skip <head> CSS/JS boilerplate)
 * 2. Find all <div class="question" ...> opening tags and their data-* attributes
 * 3. Slice inner content between question boundaries
 * 4. Extract question text, options, and determine question type
 *
 * Returns empty array if no questions found (caller should fall back to body-only text).
 */
export function extractQuizQuestions(html: string): ExtractedQuestion[] {
  // Step 1: Extract <body> content
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const bodyContent = bodyMatch ? bodyMatch[1].trim() : html;

  // Step 2: Find all question div opening tags
  // Match: <div class="question" ...data-q-id="Q1"...>
  const questionTagRe = /<div\s+class="question"\s+([^>]*)>/g;
  const questionTags: Array<{ index: number; attrs: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = questionTagRe.exec(bodyContent)) !== null) {
    questionTags.push({ index: m.index, attrs: m[1] });
  }

  if (questionTags.length === 0) return [];

  // Step 3: Find the boundary after the last question (submit button or end)
  const submitBtnMatch = bodyContent.match(/<button\s+class="submit-btn"/);
  const endBoundary = submitBtnMatch ? submitBtnMatch.index : bodyContent.length;

  const questions: ExtractedQuestion[] = [];

  for (let i = 0; i < questionTags.length; i++) {
    const start = questionTags[i].index;
    const tagEnd = bodyContent.indexOf(">", start) + 1;
    // End of this question's inner content = start of next question, or end boundary
    const nextStart = i + 1 < questionTags.length ? questionTags[i + 1].index : endBoundary;
    const innerContent = bodyContent.slice(tagEnd, nextStart);

    // Parse attributes from the opening tag
    const attrs = questionTags[i].attrs;
    const qId = extractAttr(attrs, "data-q-id") ?? "";
    const answerKey = extractAttr(attrs, "data-answer");
    const conceptsStr = extractAttr(attrs, "data-concepts");
    const explanation = extractAttr(attrs, "data-explanation");

    // Determine question type from input elements
    const questionType = detectQuestionType(innerContent);

    // Extract question text from h3/h2
    const questionText = extractQuestionText(innerContent);

    // Extract options or placeholder
    const options = questionType === "radio" || questionType === "checkbox"
      ? extractOptions(innerContent)
      : [];
    const placeholder = questionType === "text" || questionType === "textarea"
      ? extractPlaceholder(innerContent)
      : null;

    questions.push({
      question_ref: qId,
      question_type: questionType,
      question_text: questionText,
      answer_key: answerKey ?? null,
      concepts: conceptsStr ? conceptsStr.split(",").map((c) => c.trim()).filter(Boolean) : [],
      explanation: explanation ?? null,
      options,
      placeholder,
    });
  }

  return questions;
}

// ---------------------------------------------------------------------------
// formatQuizSummary — format extracted questions for LLM prompt
// ---------------------------------------------------------------------------

/**
 * Format extracted questions into a compact text summary for the LLM prompt.
 * Typically 2000-3000 chars for 10 questions — well within token budget.
 */
export function formatQuizSummary(questions: ExtractedQuestion[]): string {
  if (questions.length === 0) return "";

  return questions.map((q) => {
    const parts: string[] = [];

    // Header line: Q1 [radio, answer=B, concepts=..., explanation="..."]
    const meta: string[] = [q.question_type];
    if (q.answer_key !== null) meta.push(`answer=${q.answer_key}`);
    if (q.concepts.length > 0) meta.push(`concepts=${q.concepts.join(",")}`);
    if (q.explanation !== null) meta.push(`explanation="${truncateExplanation(q.explanation, 120)}"`);
    parts.push(`${q.question_ref} [${meta.join(", ")}]`);

    // Question text
    parts.push(`题目: ${q.question_text}`);

    // Options (radio/checkbox)
    if (q.options.length > 0) {
      parts.push(`选项: ${q.options.join(" | ")}`);
    }

    // Placeholder (text/textarea)
    if (q.placeholder !== null) {
      parts.push(`提示: ${q.placeholder}`);
    }

    return parts.join("\n");
  }).join("\n\n");
}

// ---------------------------------------------------------------------------
// formatQuizFallback — fallback when extraction yields nothing
// ---------------------------------------------------------------------------

/**
 * When extractQuizQuestions returns empty, fall back to body-only text.
 * Strips <head> CSS/JS but preserves body content (typically 4000-6000 chars).
 */
export function formatQuizFallback(html: string): string {
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const bodyContent = bodyMatch ? bodyMatch[1].trim() : html;
  return bodyContent.slice(0, 8000);
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Extract a data-attribute value from an attribute string. */
function extractAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`${name}="([^"]*)"`);
  const match = attrs.match(re);
  return match ? match[1] : undefined;
}

/** Detect question type from inner HTML content. */
function detectQuestionType(inner: string): "radio" | "checkbox" | "text" | "textarea" {
  if (inner.includes('type="checkbox"')) return "checkbox";
  if (inner.includes('type="radio"')) return "radio";
  if (/<textarea/i.test(inner)) return "textarea";
  return "text";
}

/** Extract question text from h3 or h2 tag, stripping inner HTML tags. */
function extractQuestionText(inner: string): string {
  const h3Match = inner.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
  const h2Match = inner.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
  const raw = h3Match ? h3Match[1] : h2Match ? h2Match[1] : "";
  return stripHtmlTags(raw).trim();
}

/** Extract option labels from radio/checkbox inputs. */
function extractOptions(inner: string): string[] {
  const labelRe = /<label[^>]*>([\s\S]*?)<\/label>/gi;
  const options: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = labelRe.exec(inner)) !== null) {
    const text = stripHtmlTags(m[1]).trim();
    if (text) options.push(text);
  }
  return options;
}

/** Extract placeholder text from text/textarea input. */
function extractPlaceholder(inner: string): string | null {
  const phMatch = inner.match(/placeholder="([^"]*)"/i);
  return phMatch ? phMatch[1] : null;
}

/** Strip HTML tags from text, preserving LaTeX ($...$) and entities. */
function stripHtmlTags(text: string): string {
  // Remove HTML tags but preserve their text content
  return text.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
}

/** Truncate explanation to fit within the summary format. */
function truncateExplanation(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 1) + "…";
}
