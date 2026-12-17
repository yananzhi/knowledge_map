/**
 * Browser-side script: check for unrendered LaTeX in the DOM.
 * Injected by validateHtmlWithPlaywright via page.addScriptTag.
 *
 * Scans visible text nodes for $...$ or $$...$$ patterns that were NOT
 * processed by KaTeX (i.e., they are still raw text, not wrapped in .katex spans).
 */
window.__checkUnrenderedLatex = function() {
  var errors = [];
  var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode: function(node) {
      var parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.tagName === 'SCRIPT' || parent.tagName === 'STYLE') return NodeFilter.FILTER_REJECT;
      if (parent.classList.contains('katex') || parent.classList.contains('katex-display')) return NodeFilter.FILTER_REJECT;
      if (parent.closest('.katex')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  while (walker.nextNode()) {
    var text = walker.currentNode.textContent || '';
    var inlineMatch = text.match(/\$([^$]+)\$/);
    if (inlineMatch && /\\|\^|_/.test(inlineMatch[1])) {
      var el = walker.currentNode.parentElement;
      var tag = el ? el.tagName.toLowerCase() : 'unknown';
      errors.push('Unrendered LaTeX: "' + text.trim().substring(0, 80) + '" in <' + tag + '>');
    }
  }
  return errors;
};
