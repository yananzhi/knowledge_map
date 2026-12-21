/**
 * HTML document template builders extracted from tools.ts.
 *
 * These are pure string-construction functions (no IO, no business logic),
 * kept here to keep tools.ts focused on tool orchestration.
 */
import { collapseDoubleBackslashLatex } from "@knowledge-world/shared";

/** Clean a possibly-fenced HTML fragment: strip markdown code fences and
 *  truncate trailing LLM explanation text after the last HTML closing tag. */
export function cleanHtmlBody(bodyContent: string): string {
  let cleaned = bodyContent.trim();
  // Strip markdown code fences
  const fenceMatch = cleaned.match(/^```(?:html)?\s*\n?([\s\S]*?)\n?\s*```$/);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  } else {
    cleaned = cleaned.replace(/^```(?:html)?\s*\n?/, "");
    // Handle closing fence with trailing text after it
    cleaned = cleaned.replace(/\n?\s*```[\s\S]*$/, "");
  }
  // Truncate after the last HTML closing tag to remove trailing LLM explanation text
  const lastClosing = cleaned.match(/<\/(?:script|style|body|html|svg|table|canvas|div)[^>]*>\s*$/i);
  if (lastClosing) {
    const endIdx = (lastClosing.index ?? 0) + lastClosing[0].length;
    cleaned = cleaned.substring(0, endIdx);
  }
  return cleaned.trim();
}

/** Build a full HTML document for a page node. Embeds KaTeX/MathJax, quiz
 *  evaluation JS, and the LaTeX auto-render MutationObserver system.
 *  nodeId/htmlFile are injected into evaluateAnswers()/submitAnswers() JS;
 *  if not provided, placeholders {NODE_ID}/{HTML_FILE} remain — callers MUST
 *  replace them. Prefer passing these parameters directly. */
export function buildHtmlDocument(title: string, bodyContent: string, nodeId?: string, htmlFile?: string): string {
  // LLM 有时会把 JSON 转义习惯带进 html 入参（`\\times` / `\\pi`），KaTeX 会把
  // `\\` 当换行导致公式显示为原文（2026-09-07 实证）。正确输入是单斜杠，
  // 归一化对其是 no-op。前端 twin：MessageContent.tsx。
  bodyContent = collapseDoubleBackslashLatex(bodyContent);
  // nodeId/htmlFile are injected into evaluateAnswers()/submitAnswers() JS.
  // If not provided, placeholders {NODE_ID}/{HTML_FILE} remain — callers MUST replace them.
  // Prefer passing these parameters directly to avoid reliance on post-hoc .replace().
  const resolvedNodeId = nodeId ?? "{NODE_ID}";
  const resolvedHtmlFile = htmlFile ?? "{HTML_FILE}";
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css">
  <script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js"></script>
  <script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/contrib/auto-render.min.js"
    onload="renderMathInElement(document.body, {delimiters: [{left: '$$', right: '$$', display: true},{left: '$', right: '$', display: false}]}); __onKatexReady();"></script>
  <script>window.MathJax = {tex: {inlineMath: [['$','$']], displayMath: [['$$','$$']]}, startup: {typeset: false}};</script>
  <script async src="https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js"></script>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 800px; margin: 0 auto; padding: 20px; line-height: 1.8; color: #333; }
    h1 { color: #4a90d9; border-bottom: 2px solid #4a90d9; padding-bottom: 8px; }
    h2 { margin-top: 24px; }
    .example { background: #f0f8ff; border-left: 4px solid #4a90d9; padding: 12px 16px; margin: 16px 0; border-radius: 4px; }
    .tip { background: #fff8e1; border-left: 4px solid #ff9800; padding: 12px 16px; margin: 16px 0; border-radius: 4px; }
    .back-btn { display: inline-block; padding: 6px 16px; background: #f0f0f0; border: 1px solid #ddd; border-radius: 4px; cursor: pointer; margin-bottom: 16px; font-size: 14px; }
    .back-btn:hover { background: #e0e0e0; }
    .submit-btn { display: inline-block; padding: 8px 24px; background: #4a90d9; color: #fff; border: none; border-radius: 4px; cursor: pointer; font-size: 14px; }
    .submit-btn:hover { background: #3a7bc8; }
    .real-world { background: #e8f5e9; border-left: 4px solid #4caf50; padding: 12px 16px; margin: 16px 0; border-radius: 4px; }
    .counter-intuitive { background: #fce4ec; border-left: 4px solid #e91e63; padding: 12px 16px; margin: 16px 0; border-radius: 4px; }
    .prerequisites { background: #f3e5f5; border-left: 4px solid #9c27b0; padding: 12px 16px; margin: 16px 0; border-radius: 4px; list-style: disc; padding-left: 32px; }
    .animation-container { background: #fafafa; border: 2px dashed #bdbdbd; padding: 16px; margin: 16px 0; border-radius: 8px; text-align: center; position: relative; min-height: 80px; }
    .animation-container:has(> .anim-scene), .animation-container:has(> style) { background: #fff; border: 1px solid #e0e0e0; }
    .anim-scene { min-height: 200px; }
    .viz-toolbar { position: absolute; top: 8px; right: 8px; z-index: 10; display: flex; gap: 4px; }
    .expand-btn, .fullscreen-btn { width: 32px; height: 32px; border: none; border-radius: 6px; background: rgba(255,255,255,0.85); color: #555; font-size: 18px; line-height: 32px; cursor: pointer; box-shadow: 0 1px 4px rgba(0,0,0,0.15); transition: background 0.2s, transform 0.15s; display: flex; align-items: center; justify-content: center; }
    .expand-btn:hover, .fullscreen-btn:hover { background: #fff; transform: scale(1.1); }
    .animation-container.expanded .viz-iframe { height: 90vh; }
    .animation-container:fullscreen { background: #fff; padding: 24px; border: none; border-radius: 0; width: 100%; height: 100%; overflow: auto; }
    .animation-container:fullscreen .viz-iframe { flex: 1; width: 100%; height: 100% !important; border-radius: 0; border: none; }
    .animation-container:fullscreen .viz-toolbar { position: fixed; top: 12px; right: 12px; z-index: 100; }
    .animation-container:fullscreen .feedback-hint { display: none; }
    .animation-container:-webkit-full-screen { background: #fff; padding: 24px; border: none; border-radius: 0; width: 100%; height: 100%; overflow: auto; }
    .animation-container:-webkit-full-screen .viz-iframe { flex: 1; width: 100%; height: 100% !important; border-radius: 0; border: none; }
    .animation-container:-webkit-full-screen .viz-toolbar { position: fixed; top: 12px; right: 12px; z-index: 100; }
    .animation-container:-webkit-full-screen .feedback-hint { display: none; }
    .interactive { cursor: pointer; transition: transform 0.2s ease, box-shadow 0.2s ease; }
    .interactive:hover { transform: scale(1.05); box-shadow: 0 4px 12px rgba(0,0,0,0.15); }
    .feedback-hint { font-size: 0.85em; color: #999; margin-top: 8px; font-style: italic; }
    .question.correct { background: #e8f5e9; border-left: 4px solid #4caf50; padding: 8px 12px; margin: 8px 0; border-radius: 4px; }
    .question.wrong { background: #fce4ec; border-left: 4px solid #e91e63; padding: 8px 12px; margin: 8px 0; border-radius: 4px; }
    .question.pending { background: #fff8e1; border-left: 4px solid #ff9800; padding: 8px 12px; margin: 8px 0; border-radius: 4px; }
    .question .result-icon { font-weight: bold; margin-left: 8px; display: inline-block; white-space: nowrap; }
    .question.correct .result-icon { color: #4caf50; }
    .question.wrong .result-icon { color: #e91e63; }
    .question.pending .result-icon { color: #ff9800; }
    .quiz-result { background: #f5f5f5; border: 2px solid #4a90d9; padding: 16px; margin: 16px 0; border-radius: 8px; text-align: center; }
    .quiz-result .score { font-size: 32px; font-weight: bold; color: #4a90d9; }
    .quiz-result .detail { font-size: 14px; color: #666; margin-top: 4px; }
    .evaluate-btn { display: inline-block; padding: 8px 24px; background: #ff9800; color: #fff; border: none; border-radius: 4px; cursor: pointer; font-size: 14px; margin-top: 12px; position: relative; }
    .evaluate-btn:hover { background: #f57c00; }
    .evaluate-btn:disabled { background: #ccc; cursor: not-allowed; }
    .evaluate-btn[title]:hover::after { content: attr(title); position: absolute; bottom: 100%; left: 50%; transform: translateX(-50%); background: #333; color: #fff; padding: 6px 10px; border-radius: 4px; font-size: 12px; white-space: nowrap; z-index: 100; pointer-events: none; margin-bottom: 4px; }
    .clear-btn { display: inline-block; padding: 6px 16px; background: #f5f5f5; border: 1px solid #ddd; border-radius: 4px; cursor: pointer; font-size: 14px; color: #666; margin-top: 12px; }
    .clear-btn:hover { background: #e8e8e8; }
    .correct-answer-box { background: #e3f2fd; border-left: 4px solid #1976d2; padding: 8px 12px; margin: 8px 0; border-radius: 4px; font-size: 0.95em; }
    .correct-answer-box .label { font-weight: bold; color: #1565c0; }
    .explanation-box { background: #f3e5f5; border-left: 4px solid #7b1fa2; padding: 8px 12px; margin: 8px 0; border-radius: 4px; font-size: 0.95em; }
    .explanation-box .label { font-weight: bold; color: #6a1b9a; }
    .answer-analysis { background: #f8fafc; border: 1px solid #e2e8f0; border-left: 4px solid #1976d2; padding: 10px 14px; margin: 10px 0; border-radius: 6px; font-size: 0.95em; line-height: 1.6; overflow-wrap: anywhere; }
    .answer-analysis[hidden] { display: none !important; }
    .answer-analysis-head { font-weight: bold; color: #1565c0; margin-bottom: 6px; }
    .answer-analysis .knowledge-point { background: #e8f5e9; border-left: 3px solid #43a047; padding: 6px 10px; margin: 6px 0; border-radius: 4px; color: #1b5e20; }
    .option-analysis-list { list-style: none; padding-left: 0; margin: 8px 0; display: flex; flex-direction: column; gap: 6px; }
    .option-analysis { padding: 6px 10px; border-radius: 4px; background: #fff; border: 1px solid #e0e0e0; }
    .option-analysis.option-correct { background: #e8f5e9; border-color: #81c784; }
    .option-analysis.option-wrong { background: #ffebee; border-color: #ef9a9a; }
    .option-mark { font-weight: bold; margin-right: 6px; }
    .option-correct .option-mark { color: #2e7d32; }
    .option-wrong .option-mark { color: #c62828; }
    .answer-explanation { background: #f3e5f5; border-left: 3px solid #7b1fa2; padding: 6px 10px; margin: 6px 0 0; border-radius: 4px; }
    @media (max-width: 600px) {
      .answer-analysis { padding: 8px 10px; font-size: 0.9em; }
      .option-analysis { padding: 5px 8px; }
    }
  </style>
  <script>
    function postToHost(action, payload) {
      console.log("[page-iframe] postToHost called:", { action: action, origin: window.location.origin, targetOrigin: "*" });
      try { window.parent.postMessage({ action: action, payload: payload, timestamp: Date.now() }, "*"); }
      catch (e) { console.warn("[page-iframe] postMessage failed:", e); }
    }
    function goBack() { postToHost("navigate_back", {}); }
    function submitAnswers(answers) { postToHost("submit_answers", { answers: answers, nodeId: "${resolvedNodeId}", htmlFile: "${resolvedHtmlFile}" }); }
    function getAnswers() {
      var answers = {};
      var questions = document.querySelectorAll('[data-q-id]');
      for (var i = 0; i < questions.length; i++) {
        var qId = questions[i].getAttribute('data-q-id');
        var radios = questions[i].querySelectorAll('input[type="radio"]:checked');
        var selects = questions[i].querySelectorAll('select');
        var texts = questions[i].querySelectorAll('input[type="text"], textarea');
        var checkboxes = questions[i].querySelectorAll('input[type="checkbox"]:checked');
        if (radios.length > 0) {
          answers[qId] = radios[0].value;
        } else if (selects.length > 0 && selects[0].value) {
          answers[qId] = selects[0].value;
        } else if (checkboxes.length > 0) {
          answers[qId] = Array.from(checkboxes).map(function(cb) { return cb.value; });
        } else if (texts.length > 0 && texts[0].value.trim()) {
          answers[qId] = texts[0].value.trim();
        } else {
          answers[qId] = "";
        }
      }
      return answers;
    }
    function __answerAnalysisBlocks(root) {
      var blocks = [];
      if (!root || !root.querySelectorAll) return blocks;
      var nested = root.querySelectorAll('[data-answer-analysis]');
      for (var i = 0; i < nested.length; i++) {
        if (blocks.indexOf(nested[i]) < 0) blocks.push(nested[i]);
      }
      return blocks;
    }
    function __setAnswerAnalysisHidden(questionEl, hidden) {
      var blocks = __answerAnalysisBlocks(questionEl);
      for (var i = 0; i < blocks.length; i++) {
        if (hidden) {
          blocks[i].hidden = true;
          blocks[i].setAttribute('hidden', '');
        } else {
          blocks[i].hidden = false;
          blocks[i].removeAttribute('hidden');
        }
      }
      return blocks.length;
    }
    function __hideAllAnswerAnalyses() {
      var questions = document.querySelectorAll('[data-q-id]');
      for (var i = 0; i < questions.length; i++) {
        __setAnswerAnalysisHidden(questions[i], true);
      }
    }
    function __cleanOptionTextNode(node) {
      var text = node.nodeValue;
      if (!text) return;
      var cleaned = text
        .replace(/\\s*(?:\\u2014\\u2014|--|\\u2014)\\s*(?:\\u2713|\\u2717)?\\s*(?:\\u6B63\\u786E|\\u9519\\u8BEF)\\s*[。.：:，,]?\\s*/g, ' ')
        .replace(/^(\\s*[A-D][.、．]\\s*)(?:\\u2713|\\u2717)?\\s*(?:\\u6B63\\u786E|\\u9519\\u8BEF)(?=\\s*(?:[。.：:，,]|$))\\s*[。.：:，,]?\\s*/, '$1')
        .replace(/^(\\s*[。.：:，,]\\s*)(?:\\u2713|\\u2717)?\\s*(?:\\u6B63\\u786E|\\u9519\\u8BEF)(?=\\s*(?:[。.：:，,]|$))\\s*[。.：:，,]?\\s*/, '$1')
        .replace(/^(\\s*)(?:\\u2713|\\u2717)?\\s*(?:\\u6B63\\u786E|\\u9519\\u8BEF)(?=\\s*(?:[。.：:，,]|$))\\s*[。.：:，,]?\\s*/, '$1');
      if (cleaned !== text) node.nodeValue = cleaned;
    }
    function __stripDuplicateOptionVerdict(optEl) {
      var nodes = optEl.childNodes;
      if (!nodes) return;
      for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        if (node.nodeType === 3) {
          __cleanOptionTextNode(node);
        } else if (node.nodeType === 1 && node.childNodes) {
          if (node.classList && (node.classList.contains('option-mark') || node.classList.contains('katex'))) continue;
          __stripDuplicateOptionVerdict(node);
        }
      }
    }
    function __markOptionAnalysis(questionEl, answerAttr) {
      var correctSet = String(answerAttr || '').split(',')
        .map(function(v) { return v.trim().toUpperCase(); })
        .filter(function(v) { return v !== ''; });
      var blocks = __answerAnalysisBlocks(questionEl);
      for (var b = 0; b < blocks.length; b++) {
        var options = blocks[b].querySelectorAll('.option-analysis');
        for (var i = 0; i < options.length; i++) {
          var optEl = options[i];
          var optKey = String(optEl.getAttribute('data-option') || '').trim().toUpperCase();
          var isCorrect = correctSet.indexOf(optKey) >= 0;
          optEl.classList.remove('option-correct', 'option-wrong');
          optEl.classList.add(isCorrect ? 'option-correct' : 'option-wrong');
          var mark = optEl.querySelector('.option-mark');
          if (!mark) {
            mark = document.createElement('span');
            mark.className = 'option-mark';
            if (optEl.firstChild) optEl.insertBefore(mark, optEl.firstChild);
            else optEl.appendChild(mark);
          }
          mark.textContent = isCorrect ? '\\u2713 \\u6B63\\u786E' : '\\u2717 \\u9519\\u8BEF';
          __stripDuplicateOptionVerdict(optEl);
        }
      }
    }
    function __renderLegacyAnswer(questionEl, answerAttr) {
      var existingBoxes = questionEl.querySelectorAll('.correct-answer-box, .explanation-box');
      for (var k = 0; k < existingBoxes.length; k++) { existingBoxes[k].remove(); }
      var correctBox = document.createElement('div');
      correctBox.className = 'correct-answer-box';
      var correctHtml = '<span class="label">\\u6B63\\u786E\\u7B54\\u6848\\uFF1A</span> ' + escapeHtml(answerAttr);
      var conceptsAttr = questionEl.getAttribute('data-concepts');
      if (conceptsAttr && conceptsAttr !== '') {
        correctHtml += '<div class="knowledge-point"><span class="label">\\u8003\\u5BDF\\u77E5\\u8BC6\\u70B9\\uFF1A</span> ' + escapeHtml(conceptsAttr) + '</div>';
      }
      correctBox.innerHTML = correctHtml;
      questionEl.appendChild(correctBox);
      var explanationAttr = questionEl.getAttribute('data-explanation');
      if (explanationAttr && explanationAttr !== '') {
        var explBox = document.createElement('div');
        explBox.className = 'explanation-box';
        explBox.innerHTML = '<span class="label">\\u89E3\\u6790\\uFF1A</span> ' + escapeHtml(explanationAttr);
        questionEl.appendChild(explBox);
      }
    }
    function checkAnswers() {
      var answers = getAnswers();
      var questions = document.querySelectorAll('[data-q-id]');
      var correct = 0;
      var wrong = 0;
      var pending = 0;
      var total = questions.length;
      for (var i = 0; i < questions.length; i++) {
        var q = questions[i];
        var qId = q.getAttribute('data-q-id');
        var answerAttr = q.getAttribute('data-answer');
        var userAnswer = answers[qId];
        q.classList.remove('correct', 'wrong', 'pending');
        var existingIcon = q.querySelector('.result-icon');
        if (existingIcon) existingIcon.remove();
        var existingBoxes = q.querySelectorAll('.correct-answer-box, .explanation-box');
        for (var k = 0; k < existingBoxes.length; k++) { existingBoxes[k].remove(); }
        var heading = q.querySelector('h3') || q.querySelector('h2') || q.querySelector('p');
        if (!answerAttr || answerAttr === '') {
          q.classList.add('pending');
          pending++;
          if (heading) { var icon = document.createElement('span'); icon.className = 'result-icon'; icon.textContent = ' \\u23F3 \\u5F85AI\\u8BC4\\u4F30'; heading.appendChild(icon); }
          // Static reference analysis (if the page ships one) is revealed for pending questions too.
          __setAnswerAnalysisHidden(q, false);
        } else {
          var isCorrect = checkSingleAnswer(userAnswer, answerAttr, q);
          if (isCorrect) {
            q.classList.add('correct');
            correct++;
            if (heading) { var icon = document.createElement('span'); icon.className = 'result-icon'; icon.textContent = ' \\u2713'; heading.appendChild(icon); }
          } else {
            q.classList.add('wrong');
            wrong++;
            if (heading) { var icon = document.createElement('span'); icon.className = 'result-icon'; icon.textContent = ' \\u2717'; heading.appendChild(icon); }
          }
          // Both correct and wrong answers reveal the full analysis.
          var staticCount = __setAnswerAnalysisHidden(q, false);
          if (staticCount > 0) {
            __markOptionAnalysis(q, answerAttr);
          } else {
            __renderLegacyAnswer(q, answerAttr);
          }
        }
      }
      var resultDiv = document.getElementById('quiz-result');
      if (!resultDiv) {
        resultDiv = document.createElement('div');
        resultDiv.id = 'quiz-result';
        resultDiv.className = 'quiz-result';
        var submitBtn = document.querySelector('.submit-btn');
        if (submitBtn && submitBtn.parentNode) { submitBtn.parentNode.insertBefore(resultDiv, submitBtn); }
        else { document.body.appendChild(resultDiv); }
      }
      var checkableTotal = total - pending;
      var percentage = checkableTotal > 0 ? Math.round((correct / checkableTotal) * 100) : 0;
      resultDiv.innerHTML = '<div class="score">' + percentage + '\\u5206</div>' +
        '<div class="detail">\\u5171' + total + '\\u9898\\uFF1A' + correct + '\\u5BF9 ' + wrong + '\\u9519 ' + pending + '\\u5F85\\u8BC4\\u4F30</div>';
      var submitBtn = document.querySelector('.submit-btn');
      if (submitBtn) submitBtn.style.display = 'none';
      var evalBtn = document.getElementById('evaluate-btn');
      if (evalBtn) evalBtn.style.display = 'inline-block';
      renderMath(document.body);
    }
    function checkSingleAnswer(userAnswer, answerAttr, questionEl) {
      var hasRadios = questionEl.querySelectorAll('input[type="radio"]').length > 0;
      var hasCheckboxes = questionEl.querySelectorAll('input[type="checkbox"]').length > 0;
      var hasText = questionEl.querySelectorAll('input[type="text"]').length > 0;
      if (hasRadios) {
        var userVal = (userAnswer || '').toString().trim();
        if (userVal === '') return false;
        return userVal === answerAttr.trim();
      } else if (hasCheckboxes) {
        var userVals = Array.isArray(userAnswer) ? userAnswer.slice().map(function(v) { return v.trim(); }).sort() : [];
        if (userVals.length === 0) return false;
        var correctVals = answerAttr.split(',').map(function(v) { return v.trim(); }).sort();
        if (userVals.length !== correctVals.length) return false;
        for (var j = 0; j < userVals.length; j++) { if (userVals[j] !== correctVals[j]) return false; }
        return true;
      } else if (hasText) {
        var userText = (userAnswer || '').toString().trim();
        if (userText === '') return false;
        var alternatives = answerAttr.split('|').map(function(a) { return a.trim().toLowerCase(); });
        return alternatives.indexOf(userText.toLowerCase()) >= 0;
      }
      return false;
    }
    function escapeHtml(text) {
      var div = document.createElement('div');
      div.appendChild(document.createTextNode(text));
      return div.innerHTML;
    }
    function evaluateAnswers() {
      var answers = getAnswers();
      var evalBtn = document.getElementById('evaluate-btn');
      if (evalBtn) {
        if (!evalBtn.dataset.origLabel) { evalBtn.dataset.origLabel = evalBtn.textContent || '\\u8BC4\\u4F30\\u5E76\\u5F55\\u5165\\u9519\\u9898\\u672C'; }
        if (!evalBtn.dataset.origTitle) { evalBtn.dataset.origTitle = evalBtn.title || ''; }
        evalBtn.disabled = true; evalBtn.textContent = '\\u8BC4\\u4F30\\u4E2D...'; evalBtn.removeAttribute('title');
      }
      postToHost("evaluate_answers", { answers: answers, nodeId: "${resolvedNodeId}", htmlFile: "${resolvedHtmlFile}" });
    }
    function goFullscreen(containerId) {
      var c = document.getElementById(containerId);
      if (c && c.requestFullscreen) c.requestFullscreen().catch(function(){});
      else if (c && c.webkitRequestFullscreen) c.webkitRequestFullscreen();
    }
    document.addEventListener('fullscreenchange', function() {
      document.querySelectorAll('.animation-container').forEach(function(c) {
        if (document.fullscreenElement === c) {
          c.dataset.wasExpanded = c.classList.contains('expanded') ? '1' : '';
          c.classList.remove('expanded');
        } else if (c.dataset.wasExpanded !== undefined) {
          if (c.dataset.wasExpanded === '1') {
            c.classList.add('expanded');
            var iframe = c.querySelector('.viz-iframe');
            if (iframe) iframe.style.height = '90vh';
          } else {
            var iframe = c.querySelector('.viz-iframe');
            if (iframe) iframe.style.height = '400px';
          }
          delete c.dataset.wasExpanded;
        }
      });
    });
    // LaTeX auto-render system: deferred execution + MutationObserver
    var __katexReady = false;
    var __katexQueue = [];
    var __mathObserverRAF = null;

    function renderMath(container) {
      var target = container || document.body;
      if (__katexReady && typeof renderMathInElement === 'function') {
        renderMathInElement(target, {
          delimiters: [
            {left: '$$', right: '$$', display: true},
            {left: '$', right: '$', display: false}
          ]
        });
      } else {
        __katexQueue.push(target);
      }
    }

    function __onKatexReady() {
      __katexReady = true;
      while (__katexQueue.length > 0) {
        var target = __katexQueue.shift();
        if (typeof renderMathInElement === 'function') {
          renderMathInElement(target, {
            delimiters: [
              {left: '$$', right: '$$', display: true},
              {left: '$', right: '$', display: false}
            ]
          });
        }
      }
    }

    function __scheduleMathRender() {
      if (__mathObserverRAF !== null) return;
      __mathObserverRAF = requestAnimationFrame(function() {
        __mathObserverRAF = null;
        renderMath(document.body);
      });
    }

    function __isInsideKatex(el) {
      var node = el;
      while (node && node.nodeType === Node.ELEMENT_NODE) {
        if (node.classList && (
          node.classList.contains('katex') ||
          node.classList.contains('katex-display') ||
          node.classList.contains('katex-mathml')
        )) return true;
        node = node.parentElement;
      }
      return false;
    }

    function __initMathObserver() {
      if (typeof MutationObserver === 'undefined') return;
      var observer = new MutationObserver(function(mutations) {
        for (var i = 0; i < mutations.length; i++) {
          var m = mutations[i];
          var target = m.target;
          if (target.nodeType === Node.ELEMENT_NODE && __isInsideKatex(target)) continue;
          if (target.nodeType === Node.TEXT_NODE && target.parentElement && __isInsideKatex(target.parentElement)) continue;
          var skip = false;
          if (m.addedNodes) {
            for (var j = 0; j < m.addedNodes.length; j++) {
              var node = m.addedNodes[j];
              if (node.nodeType === Node.ELEMENT_NODE && __isInsideKatex(node)) { skip = true; break; }
            }
          }
          if (skip) continue;
          __scheduleMathRender();
          return;
        }
      });
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true
      });
    }

    if (document.body) {
      __initMathObserver();
    } else {
      document.addEventListener('DOMContentLoaded', __initMathObserver);
    }

    // --- Quiz answer state persistence (localStorage) ---
    // Answer state (radio/checkbox/text/select) auto-saves on change and is
    // restored on load — refreshing the page no longer loses progress.
    // clearQuizState() is the public hook for the LLM-provided clear button.
    function __quizStateKey() { return 'quiz-state-${resolvedNodeId}'; }
    function __saveQuizState() {
      try {
        var state = {};
        var questions = document.querySelectorAll('[data-q-id]');
        for (var i = 0; i < questions.length; i++) {
          var qId = questions[i].getAttribute('data-q-id');
          var radios = questions[i].querySelectorAll('input[type="radio"]:checked');
          var checkboxes = questions[i].querySelectorAll('input[type="checkbox"]:checked');
          var texts = questions[i].querySelectorAll('input[type="text"], textarea');
          var selects = questions[i].querySelectorAll('select');
          if (radios.length > 0) { state[qId] = { type: 'radio', value: radios[0].value }; }
          else if (checkboxes.length > 0) { state[qId] = { type: 'checkbox', value: Array.prototype.map.call(checkboxes, function(cb) { return cb.value; }) }; }
          else if (selects.length > 0 && selects[0].value) { state[qId] = { type: 'select', value: selects[0].value }; }
          else if (texts.length > 0 && texts[0].value) { state[qId] = { type: 'text', value: texts[0].value }; }
        }
        localStorage.setItem(__quizStateKey(), JSON.stringify(state));
      } catch (e) { /* localStorage unavailable (private mode) — degrade silently */ }
    }
    function __loadQuizState() {
      try {
        var raw = localStorage.getItem(__quizStateKey());
        if (!raw) return;
        var state = JSON.parse(raw);
        var questions = document.querySelectorAll('[data-q-id]');
        for (var i = 0; i < questions.length; i++) {
          var qId = questions[i].getAttribute('data-q-id');
          var saved = state[qId];
          if (!saved || !saved.type) continue;
          if (saved.type === 'radio') {
            var radios = questions[i].querySelectorAll('input[type="radio"]');
            for (var r = 0; r < radios.length; r++) { if (radios[r].value === saved.value) { radios[r].checked = true; break; } }
          } else if (saved.type === 'checkbox') {
            var cbs = questions[i].querySelectorAll('input[type="checkbox"]');
            for (var c = 0; c < cbs.length; c++) { if (cbs[c].value && String(saved.value).indexOf(cbs[c].value) >= 0) cbs[c].checked = true; }
          } else if (saved.type === 'select') {
            var sel = questions[i].querySelector('select');
            if (sel) sel.value = saved.value;
          } else if (saved.type === 'text') {
            var txt = questions[i].querySelector('input[type="text"], textarea');
            if (txt) txt.value = saved.value;
          }
        }
      } catch (e) { /* corrupt or unavailable data — ignore */ }
    }
    function clearQuizState() {
      try { localStorage.removeItem(__quizStateKey()); } catch (e) {}
      var questions = document.querySelectorAll('[data-q-id]');
      for (var i = 0; i < questions.length; i++) {
        var inputs = questions[i].querySelectorAll('input[type="radio"], input[type="checkbox"]');
        for (var j = 0; j < inputs.length; j++) { inputs[j].checked = false; }
        var texts = questions[i].querySelectorAll('input[type="text"], textarea');
        for (var k = 0; k < texts.length; k++) { texts[k].value = ''; }
        var selects = questions[i].querySelectorAll('select');
        for (var s = 0; s < selects.length; s++) { selects[s].selectedIndex = 0; }
        questions[i].classList.remove('correct', 'wrong', 'pending');
        var icons = questions[i].querySelectorAll('.result-icon');
        for (var ic = 0; ic < icons.length; ic++) { icons[ic].remove(); }
        var boxes = questions[i].querySelectorAll('.correct-answer-box, .explanation-box');
        for (var b = 0; b < boxes.length; b++) { boxes[b].remove(); }
        __setAnswerAnalysisHidden(questions[i], true);
      }
      var resultDiv = document.getElementById('quiz-result');
      if (resultDiv) resultDiv.remove();
      var submitBtn = document.querySelector('.submit-btn');
      if (submitBtn) submitBtn.style.display = '';
      var evalBtn = document.getElementById('evaluate-btn');
      if (evalBtn) {
        evalBtn.style.display = 'none';
        evalBtn.disabled = false;
        evalBtn.textContent = evalBtn.dataset.origLabel || '\\u8BC4\\u4F30\\u5E76\\u5F55\\u5165\\u9519\\u9898\\u672C';
        if (evalBtn.dataset.origTitle) { evalBtn.title = evalBtn.dataset.origTitle; }
      }
    }
    document.addEventListener('change', function() { __saveQuizState(); }, true);
    document.addEventListener('input', function(e) {
      var t = e.target;
      if (t && t.tagName && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) __saveQuizState();
    }, true);
    if (document.body) { __loadQuizState(); __hideAllAnswerAnalyses(); }
    else { document.addEventListener('DOMContentLoaded', function() { __loadQuizState(); __hideAllAnswerAnalyses(); }); }
  </script>
</head>
<body>${bodyContent}</body>
</html>`;
}

/** Build a full HTML document for an iframe-embedded visualization file.
 *  If bodyContent is already a complete HTML document, return it as-is;
 *  otherwise wrap the (cleaned) fragment with a minimal HTML document. */
export function buildVizHtmlDocument(title: string, bodyContent: string): string {
  // 与 buildHtmlDocument 同样的双斜杠归一化（覆盖完整文档原样返回路径）。
  bodyContent = collapseDoubleBackslashLatex(bodyContent);
  const cleaned = cleanHtmlBody(bodyContent);
  // If already a complete HTML document, return as-is
  if (/<html[\s>]/i.test(cleaned)) {
    return cleaned;
  }
  // Wrap fragment with minimal HTML document
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css">
  <script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js"></script>
  <script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/contrib/auto-render.min.js"
    onload="renderMathInElement(document.body, {delimiters: [{left: '$$', right: '$$', display: true},{left: '$', right: '$', display: false}]}); __onKatexReady();"></script>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; margin: 0; padding: 12px; line-height: 1.6; color: #333; box-sizing: border-box; }
    .interactive { cursor: pointer; transition: transform 0.2s ease, box-shadow 0.2s ease; }
    .interactive:hover { transform: scale(1.05); box-shadow: 0 4px 12px rgba(0,0,0,0.15); }
  </style>
  <script>
    var __katexReady = false;
    var __katexQueue = [];
    var __mathObserverRAF = null;

    function renderMath(container) {
      var target = container || document.body;
      if (__katexReady && typeof renderMathInElement === 'function') {
        renderMathInElement(target, {
          delimiters: [
            {left: '$$', right: '$$', display: true},
            {left: '$', right: '$', display: false}
          ]
        });
      } else {
        __katexQueue.push(target);
      }
    }

    function __onKatexReady() {
      __katexReady = true;
      while (__katexQueue.length > 0) {
        var target = __katexQueue.shift();
        if (typeof renderMathInElement === 'function') {
          renderMathInElement(target, {
            delimiters: [
              {left: '$$', right: '$$', display: true},
              {left: '$', right: '$', display: false}
            ]
          });
        }
      }
    }

    function __scheduleMathRender() {
      if (__mathObserverRAF !== null) return;
      __mathObserverRAF = requestAnimationFrame(function() {
        __mathObserverRAF = null;
        renderMath(document.body);
      });
    }

    function __isInsideKatex(el) {
      var node = el;
      while (node && node.nodeType === Node.ELEMENT_NODE) {
        if (node.classList && (
          node.classList.contains('katex') ||
          node.classList.contains('katex-display') ||
          node.classList.contains('katex-mathml')
        )) return true;
        node = node.parentElement;
      }
      return false;
    }

    function __initMathObserver() {
      if (typeof MutationObserver === 'undefined') return;
      var observer = new MutationObserver(function(mutations) {
        for (var i = 0; i < mutations.length; i++) {
          var m = mutations[i];
          var target = m.target;
          if (target.nodeType === Node.ELEMENT_NODE && __isInsideKatex(target)) continue;
          if (target.nodeType === Node.TEXT_NODE && target.parentElement && __isInsideKatex(target.parentElement)) continue;
          var skip = false;
          if (m.addedNodes) {
            for (var j = 0; j < m.addedNodes.length; j++) {
              var node = m.addedNodes[j];
              if (node.nodeType === Node.ELEMENT_NODE && __isInsideKatex(node)) { skip = true; break; }
            }
          }
          if (skip) continue;
          __scheduleMathRender();
          return;
        }
      });
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true
      });
    }

    if (document.body) {
      __initMathObserver();
    } else {
      document.addEventListener('DOMContentLoaded', __initMathObserver);
    }
  </script>
</head>
<body>${cleaned}</body>
</html>`;
}

/** Build an intro page HTML document whose .animation-container placeholders
 *  are replaced with viz iframes (with expand/fullscreen controls), and an
 *  expand/fullscreen script is injected before </body>.
 *  nodeId/htmlFile are passed through to buildHtmlDocument so quiz-state
 *  localStorage keys and submit/evaluate payloads get the real node ID
 *  (otherwise every intro page would share the literal "{NODE_ID}" key). */
export function buildIntroPageWithViz(
  title: string,
  bodyContent: string,
  vizRefs: Array<{ viz_id: string; title: string; url: string }>,
  nodeId?: string,
  htmlFile?: string,
): string {
  let html = bodyContent;
  const expandScript = `<script>
function toggleExpand(containerId) {
  var c = document.getElementById(containerId);
  var iframe = c.querySelector('.viz-iframe');
  var btn = c.querySelector('.expand-btn');
  if (c.classList.contains('expanded')) {
    c.classList.remove('expanded');
    iframe.style.height = '400px';
    btn.textContent = '↕';
    btn.title = '展开';
  } else {
    c.classList.add('expanded');
    iframe.style.height = '90vh';
    btn.textContent = '↕';
    btn.title = '收起';
  }
}
function goFullscreen(containerId) {
  var c = document.getElementById(containerId);
  if (c.requestFullscreen) c.requestFullscreen().catch(function(){});
  else if (c.webkitRequestFullscreen) c.webkitRequestFullscreen();
}
document.addEventListener('fullscreenchange', function() {
  document.querySelectorAll('.animation-container').forEach(function(c) {
    var iframe = c.querySelector('.viz-iframe');
    if (document.fullscreenElement === c) {
      c.dataset.wasExpanded = c.classList.contains('expanded') ? '1' : '';
      c.classList.remove('expanded');
      iframe.style.height = '100%';
    } else if (c.dataset.wasExpanded !== undefined) {
      if (c.dataset.wasExpanded === '1') {
        c.classList.add('expanded');
        iframe.style.height = '90vh';
      } else {
        iframe.style.height = '400px';
      }
      delete c.dataset.wasExpanded;
    }
  });
});
</script>`;
  for (const viz of vizRefs) {
    const containerId = `anim-${viz.viz_id}`;
    const iframeHtml = `<div class="viz-toolbar">
<button class="expand-btn" onclick="toggleExpand('${containerId}')" title="展开">↕</button>
<button class="fullscreen-btn" onclick="goFullscreen('${containerId}')" title="全屏">⛶</button>
</div>
<iframe src="${viz.url}" class="viz-iframe" id="viz-${viz.viz_id}" sandbox="allow-scripts allow-same-origin allow-fullscreen" loading="lazy" style="width:100%;border:none;border-radius:8px;height:400px;"></iframe>
<div class="feedback-hint">如果动画显示异常，可以在聊天框告诉我，我会修复</div>`;
    html = html.replace(
      /<div class="animation-container">\s*<\/div>/,
      `<div class="animation-container" id="${containerId}">${iframeHtml}</div>`,
    );
  }
  // Inject expand/fullscreen script before </body> (only once)
  const pageHtml = buildHtmlDocument(title, html, nodeId, htmlFile);
  return pageHtml.replace("</body>", `${expandScript}\n</body>`);
}
