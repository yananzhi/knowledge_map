import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyFileEdit,
  findActualString,
  validateEdit,
  applyEditWithValidation,
  EDIT_ERROR_SAME_STRINGS,
  EDIT_ERROR_EMPTY_OLD,
  EDIT_ERROR_NOT_FOUND,
  EDIT_ERROR_MULTIPLE_MATCHES,
  MAX_MATCH_LINES,
} from "./file-edit.js";

// ---------------------------------------------------------------------------
// applyFileEdit
// ---------------------------------------------------------------------------

describe("applyFileEdit", () => {
  it("applies a single replacement", () => {
    const result = applyFileEdit("Hello world", "world", "universe");
    assert.strictEqual(result, "Hello universe");
  });

  it("applies replacement with replaceAll=false (first match only)", () => {
    const result = applyFileEdit("color: red; border: red;", "red", "blue", false);
    assert.strictEqual(result, "color: blue; border: red;");
  });

  it("applies replacement with replaceAll=true", () => {
    const result = applyFileEdit("color: red; border: red;", "red", "blue", true);
    assert.strictEqual(result, "color: blue; border: blue;");
  });

  it("handles deletion (new_string empty)", () => {
    const result = applyFileEdit("Hello world", " world", "");
    assert.strictEqual(result, "Hello");
  });

  it("handles deletion with trailing newline stripping", () => {
    // When deleting a line that is followed by \n, strip the \n too
    const content = "line1\nline2\nline3\n";
    const result = applyFileEdit(content, "line2", "");
    assert.strictEqual(result, "line1\nline3\n");
  });

  it("handles deletion without trailing newline when old_string ends with \\n", () => {
    const content = "line1\nline2\nline3";
    const result = applyFileEdit(content, "line2\n", "");
    assert.strictEqual(result, "line1\nline3");
  });

  it("handles multiline replacement", () => {
    const content = "<style>\n.old { color: red; }\n</style>";
    const result = applyFileEdit(content, ".old { color: red; }", ".new { color: blue; }");
    assert.strictEqual(result, "<style>\n.new { color: blue; }\n</style>");
  });

  it("returns unchanged content when old_string not found", () => {
    const result = applyFileEdit("Hello world", "not found", "something");
    assert.strictEqual(result, "Hello world");
  });

  it("handles replacement with same string (no-op)", () => {
    const result = applyFileEdit("Hello world", "world", "world");
    assert.strictEqual(result, "Hello world");
  });
});

// ---------------------------------------------------------------------------
// findActualString
// ---------------------------------------------------------------------------

describe("findActualString", () => {
  it("finds exact match", () => {
    const result = findActualString("Hello world", "world");
    assert.strictEqual(result, "world");
  });

  it("finds multiline exact match", () => {
    const content = "<style>\n  color: red;\n</style>";
    const result = findActualString(content, "  color: red;");
    assert.strictEqual(result, "  color: red;");
  });

  it("falls back to trimmed match", () => {
    const content = "  color: red;  ";
    const result = findActualString(content, "color: red;");
    // Should find the trimmed version within the content
    assert.strictEqual(result, "color: red;");
  });

  it("returns null when string not found", () => {
    const result = findActualString("Hello world", "xyz");
    assert.strictEqual(result, null);
  });

  it("returns null for empty trimmed search", () => {
    const result = findActualString("Hello world", "   ");
    assert.strictEqual(result, null);
  });

  it("finds string that appears multiple times (returns first occurrence)", () => {
    const content = "foo bar foo baz";
    const result = findActualString(content, "foo");
    assert.strictEqual(result, "foo");
  });
});

// ---------------------------------------------------------------------------
// validateEdit
// ---------------------------------------------------------------------------

describe("validateEdit", () => {
  it("returns error when old_string === new_string (error code 1)", () => {
    const result = validateEdit("Hello world", "world", "world");
    assert.strictEqual(result.valid, false);
    assert.strictEqual(result.errorCode, EDIT_ERROR_SAME_STRINGS);
  });

  it("returns error when old_string is empty (error code 2)", () => {
    const result = validateEdit("Hello world", "", "something");
    assert.strictEqual(result.valid, false);
    assert.strictEqual(result.errorCode, EDIT_ERROR_EMPTY_OLD);
  });

  it("returns error when old_string not found (error code 8)", () => {
    const result = validateEdit("Hello world", "not found", "something");
    assert.strictEqual(result.valid, false);
    assert.strictEqual(result.errorCode, EDIT_ERROR_NOT_FOUND);
  });

  it("returns error for multiple matches without replace_all (error code 9)", () => {
    const result = validateEdit("foo bar foo", "foo", "baz", false);
    assert.strictEqual(result.valid, false);
    assert.strictEqual(result.errorCode, EDIT_ERROR_MULTIPLE_MATCHES);
    assert.strictEqual(result.matchCount, 2);
  });

  it("passes for single match", () => {
    const result = validateEdit("Hello world", "world", "universe");
    assert.strictEqual(result.valid, true);
    assert.strictEqual(result.matchCount, 1);
  });

  it("passes for multiple matches with replace_all=true", () => {
    const result = validateEdit("foo bar foo", "foo", "baz", true);
    assert.strictEqual(result.valid, true);
    assert.strictEqual(result.matchCount, 2);
  });

  it("passes with trimmed match when exact match fails", () => {
    const result = validateEdit("  color: red;  ", "color: red;", "color: blue;");
    assert.strictEqual(result.valid, true);
  });

  it("returns matchCount for valid edits", () => {
    const result = validateEdit("unique string here", "unique", "other");
    assert.strictEqual(result.valid, true);
    assert.strictEqual(result.matchCount, 1);
  });

  it("P0-3: multiple matches carry body-relative line numbers (matchLines)", () => {
    const content = [
      "<h1>Title</h1>",
      '<div class="box">A</div>',
      "<p>middle</p>",
      '<div class="box">B</div>',
      "<footer>Footer</footer>",
      '<div class="box">C</div>',
    ].join("\n");
    const result = validateEdit(content, '<div class="box">', "<section>", false);
    assert.strictEqual(result.valid, false);
    assert.strictEqual(result.errorCode, EDIT_ERROR_MULTIPLE_MATCHES);
    assert.strictEqual(result.matchCount, 3);
    assert.deepStrictEqual(result.matchLines, [2, 4, 6]);
  });

  it("P0-3: matchLines capped at MAX_MATCH_LINES with total preserved", () => {
    const lines = Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? "HIT" : `filler ${i}`));
    const content = lines.join("\n");
    const result = validateEdit(content, "HIT", "MISS", false);
    assert.strictEqual(result.valid, false);
    assert.strictEqual(result.errorCode, EDIT_ERROR_MULTIPLE_MATCHES);
    assert.strictEqual(result.matchCount, 15);
    assert.ok((result.matchLines?.length ?? 0) <= MAX_MATCH_LINES);
    assert.deepStrictEqual(result.matchLines?.slice(0, 3), [1, 3, 5]);
  });

  it("P0-3: multiline old_string reports the start line of each match", () => {
    const content = [
      "<ul>",
      "  <li>one</li>",
      "  <li>two</li>",
      "</ul>",
      "<p>gap</p>",
      "<ul>",
      "  <li>three</li>",
      "</ul>",
    ].join("\n");
    const result = validateEdit(content, "<ul>", "<ol>", false);
    assert.strictEqual(result.valid, false);
    assert.strictEqual(result.errorCode, EDIT_ERROR_MULTIPLE_MATCHES);
    assert.deepStrictEqual(result.matchLines, [1, 6]);
  });
});

// ---------------------------------------------------------------------------
// applyEditWithValidation
// ---------------------------------------------------------------------------

describe("applyEditWithValidation", () => {
  it("applies a valid single replacement", () => {
    const result = applyEditWithValidation("Hello world", {
      old_string: "world",
      new_string: "universe",
    });
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.result, "Hello universe");
  });

  it("applies replacement with replace_all=true", () => {
    const result = applyEditWithValidation("foo bar foo baz", {
      old_string: "foo",
      new_string: "qux",
      replace_all: true,
    });
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.result, "qux bar qux baz");
  });

  it("returns error for identical old/new strings", () => {
    const result = applyEditWithValidation("Hello world", {
      old_string: "world",
      new_string: "world",
    });
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.errorCode, EDIT_ERROR_SAME_STRINGS);
    assert.strictEqual(result.result, "Hello world");
  });

  it("returns error for empty old_string", () => {
    const result = applyEditWithValidation("Hello world", {
      old_string: "",
      new_string: "something",
    });
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.errorCode, EDIT_ERROR_EMPTY_OLD);
  });

  it("returns error when old_string not found", () => {
    const result = applyEditWithValidation("Hello world", {
      old_string: "xyz",
      new_string: "abc",
    });
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.errorCode, EDIT_ERROR_NOT_FOUND);
    assert.strictEqual(result.result, "Hello world");
  });

  it("returns error for multiple matches without replace_all", () => {
    const result = applyEditWithValidation("foo bar foo", {
      old_string: "foo",
      new_string: "baz",
    });
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.errorCode, EDIT_ERROR_MULTIPLE_MATCHES);
  });

  it("uses trimmed fallback when exact match fails", () => {
    const result = applyEditWithValidation("  color: red;  ", {
      old_string: "color: red;",
      new_string: "color: blue;",
    });
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.result, "  color: blue;  ");
  });

  it("detects no-change after edit (post-edit validation)", () => {
    // This tests the case where the replacement produces identical content
    // after normalization. Simulate by having old/new differ only in
    // leading whitespace that gets trimmed by findActualString.
    const content = "  Hello  ";
    const result = applyEditWithValidation(content, {
      old_string: "  Hello  ",
      new_string: "  Hello  ",
    });
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.errorCode, EDIT_ERROR_SAME_STRINGS);
  });

  it("handles deletion of code", () => {
    const result = applyEditWithValidation("line1\nline2\nline3", {
      old_string: "line2\n",
      new_string: "",
    });
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.result, "line1\nline3");
  });
});

// ---------------------------------------------------------------------------
// HTML-specific scenarios
// ---------------------------------------------------------------------------

describe("HTML edit scenarios", () => {
  it("replaces a CSS rule inside <style>", () => {
    const html = "<style>\n.box { color: red; }\n</style>";
    const result = applyEditWithValidation(html, {
      old_string: ".box { color: red; }",
      new_string: ".box { color: blue; }",
    });
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.result, "<style>\n.box { color: blue; }\n</style>");
  });

  it("replaces a script function", () => {
    const html = "<script>\nfunction old() { return 1; }\n</script>";
    const result = applyEditWithValidation(html, {
      old_string: "function old() { return 1; }",
      new_string: "function new() { return 2; }",
    });
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.result, "<script>\nfunction new() { return 2; }\n</script>");
  });

  it("replaces a div with content", () => {
    const html = '<div class="container">Hello</div>';
    const result = applyEditWithValidation(html, {
      old_string: '<div class="container">Hello</div>',
      new_string: '<div class="container">World</div>',
    });
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.result, '<div class="container">World</div>');
  });

  it("deletes an element from HTML body", () => {
    const html = "<h1>Title</h1>\n<p>Content</p>\n<footer>Footer</footer>";
    const result = applyEditWithValidation(html, {
      old_string: "\n<footer>Footer</footer>",
      new_string: "",
    });
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.result, "<h1>Title</h1>\n<p>Content</p>");
  });

  it("renames a CSS class with replace_all", () => {
    const html = '<div class="old-class">Text</div>\n<style>\n.old-class { color: red; }\n</style>';
    const result = applyEditWithValidation(html, {
      old_string: "old-class",
      new_string: "new-class",
      replace_all: true,
    });
    assert.strictEqual(result.success, true);
    assert.strictEqual(
      result.result,
      '<div class="new-class">Text</div>\n<style>\n.new-class { color: red; }\n</style>',
    );
  });

  it("errors on multiple matches without replace_all for CSS class rename", () => {
    const html = '<div class="old-class">Text</div>\n<style>\n.old-class { color: red; }\n</style>';
    const result = applyEditWithValidation(html, {
      old_string: "old-class",
      new_string: "new-class",
    });
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.errorCode, EDIT_ERROR_MULTIPLE_MATCHES);
  });
});
