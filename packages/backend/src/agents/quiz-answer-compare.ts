/**
 * Pure answer comparison logic for quiz local checking.
 * Extracted from the embedded JS in buildHtmlDocument() for testability.
 *
 * @param userAnswer - The user's submitted answer: string for radio/text, string[] for checkbox
 * @param answerAttr - The data-answer attribute value from the question container
 * @param questionType - "radio" | "checkbox" | "text"
 * @returns true if the answer is correct, false otherwise
 */
export function compareAnswer(
  userAnswer: string | string[],
  answerAttr: string,
  questionType: "radio" | "checkbox" | "text",
): boolean {
  // Empty data-answer attribute means "no answer key available"
  if (answerAttr === "") return false;

  switch (questionType) {
    case "radio": {
      const userVal = (typeof userAnswer === "string" ? userAnswer : "").trim();
      if (userVal === "") return false;
      return userVal === answerAttr.trim();
    }

    case "checkbox": {
      const userVals = Array.isArray(userAnswer) ? [...userAnswer].map((v) => v.trim()).sort() : [];
      if (userVals.length === 0) return false;
      const correctVals = answerAttr.split(",").map((v) => v.trim()).sort();
      if (userVals.length !== correctVals.length) return false;
      for (let i = 0; i < userVals.length; i++) {
        if (userVals[i] !== correctVals[i]) return false;
      }
      return true;
    }

    case "text": {
      const userText = (typeof userAnswer === "string" ? userAnswer : "").trim();
      if (userText === "") return false;
      const alternatives = answerAttr.split("|").map((a) => a.trim().toLowerCase());
      return alternatives.includes(userText.toLowerCase());
    }

    default:
      return false;
  }
}
