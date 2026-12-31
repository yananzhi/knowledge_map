import { useState, type KeyboardEvent } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LatexSourceInput } from "./LatexSourceInput.js";
import { getLatexCommand } from "./latex-commands.js";
import { LATEX_RECENT_COMMANDS_STORAGE_KEY } from "./latex-recent-commands.js";

function Harness({
  initialValue = "",
  onKeyDown,
}: {
  readonly initialValue?: string;
  readonly onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  const [value, setValue] = useState(initialValue);
  return (
    <div>
      <LatexSourceInput aria-label="公式源码" value={value} onValueChange={setValue} onKeyDown={onKeyDown} />
      <output data-testid="value">{value}</output>
    </div>
  );
}

function getInput(): HTMLTextAreaElement {
  return screen.getByLabelText<HTMLTextAreaElement>("公式源码");
}

function optionNames(): string[] {
  return within(screen.getByRole("listbox", { name: "LaTeX 命令" }))
    .getAllByRole("option")
    .map((option) => option.querySelector(".note-latex-suggestion-name")?.textContent ?? "");
}

describe("LatexSourceInput autocomplete", () => {
  beforeEach(() => localStorage.clear());

  it.each([
    ["求和", "\\sum", "a_i"],
    ["积分", "\\int", "x^2"],
  ])("%s preserves the selected expression and focuses the lower limit", async (label, operator, term) => {
    const user = userEvent.setup();
    render(<Harness initialValue={"y=" + term + "+1"} />);
    const input = getInput();
    await user.click(input);
    input.setSelectionRange(2, 2 + term.length);
    await user.click(screen.getByRole("button", { name: label }));

    expect(input.value).toBe("y=" + operator + "_{}^{}{" + term + "}+1");
    await user.keyboard("0");
    expect(input.value).toBe("y=" + operator + "_{0}^{}{" + term + "}+1");
  });

  it("lists prefix matches with rendered KaTeX previews", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const input = getInput();
    await user.click(input);
    await user.type(input, "\\div");

    const listbox = await screen.findByRole("listbox", { name: "LaTeX 命令" });
    const options = within(listbox).getAllByRole("option");
    expect(options.map((option) => option.querySelector(".note-latex-suggestion-name")?.textContent))
      .toEqual(["\\div", "\\divideontimes"]);
    const firstPreview = options[0]?.querySelector(".note-latex-suggestion-preview");
    expect(firstPreview?.querySelector(".katex")).not.toBeNull();
    expect(firstPreview?.textContent).toContain("÷");
  });

  it("inserts the template on Enter and places the caret inside the first {}", async () => {
    const user = userEvent.setup();
    const onKeyDown = vi.fn();
    render(<Harness onKeyDown={onKeyDown} />);
    const input = getInput();
    await user.click(input);
    await user.type(input, "\\fra");
    expect(optionNames()).toEqual(["\\frac", "\\frak"]);
    onKeyDown.mockClear();

    await user.keyboard("{Enter}");

    expect(input.value).toBe("\\frac{}{}");
    expect(input.selectionStart).toBe(6);
    expect(input.selectionEnd).toBe(6);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onKeyDown).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(LATEX_RECENT_COMMANDS_STORAGE_KEY) ?? "[]")).toEqual(["\\frac"]);
  });

  it("leaves optional arguments out and completes word commands with a trailing space", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const input = getInput();
    await user.click(input);
    await user.type(input, "\\sqr");
    expect(optionNames()).toEqual(["\\sqrt"]);
    await user.keyboard("{Enter}");
    expect(input.value).toBe("\\sqrt{}");
    expect(input.selectionStart).toBe(6);

    await user.clear(input);
    await user.type(input, "\\alph");
    expect(optionNames()).toEqual(["\\alpha"]);
    await user.keyboard("{Enter}");
    expect(input.value).toBe("\\alpha ");
    expect(input.selectionStart).toBe(7);
  });

  it("moves the selection with ArrowDown/ArrowUp and accepts the highlighted candidate", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const input = getInput();
    await user.click(input);
    await user.type(input, "\\fr");
    expect(optionNames()).toEqual(["\\frac", "\\frak", "\\frown"]);

    await user.keyboard("{ArrowDown}");
    expect(screen.getAllByRole("option")[1]?.getAttribute("aria-selected")).toBe("true");
    await user.keyboard("{ArrowUp}");
    await user.keyboard("{ArrowUp}");
    expect(screen.getAllByRole("option")[2]?.getAttribute("aria-selected")).toBe("true");
    await user.keyboard("{Enter}");

    const expected = getLatexCommand("\\frown");
    expect(input.value).toBe(`${expected?.template} `);
    expect(input.selectionStart).toBe((expected?.template.length ?? 0) + 1);
  });

  it("closes the popup on Escape without calling the parent Escape handler, then reopens after typing", async () => {
    const user = userEvent.setup();
    const onKeyDown = vi.fn();
    render(<Harness onKeyDown={onKeyDown} />);
    const input = getInput();
    await user.click(input);
    await user.type(input, "\\fra");
    expect(screen.getByRole("listbox")).toBeTruthy();
    onKeyDown.mockClear();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onKeyDown).not.toHaveBeenCalled();
    expect(getInput()).toBe(input);

    await user.type(input, "c");
    expect(optionNames()).toEqual(["\\frac"]);
    onKeyDown.mockClear();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onKeyDown).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect((onKeyDown.mock.calls[0]?.[0] as KeyboardEvent<HTMLTextAreaElement>).key).toBe("Escape");
  });

  it("calls the parent Enter handler when no popup is open, and restores it after accepting", async () => {
    const user = userEvent.setup();
    const onKeyDown = vi.fn();
    render(<Harness onKeyDown={onKeyDown} />);
    const input = getInput();
    await user.click(input);
    await user.type(input, "\\zzzz");
    expect(screen.queryByRole("listbox")).toBeNull();
    onKeyDown.mockClear();
    await user.keyboard("{Enter}");
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect((onKeyDown.mock.calls[0]?.[0] as KeyboardEvent<HTMLTextAreaElement>).key).toBe("Enter");

    await user.clear(input);
    await user.type(input, "\\sqr");
    onKeyDown.mockClear();
    await user.keyboard("{Enter}");
    expect(input.value).toBe("\\sqrt{}");
    expect(onKeyDown).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect((onKeyDown.mock.calls[0]?.[0] as KeyboardEvent<HTMLTextAreaElement>).key).toBe("Enter");
  });

  it("shows recently used commands first for a lone backslash", async () => {
    localStorage.setItem(LATEX_RECENT_COMMANDS_STORAGE_KEY, JSON.stringify(["\\sum", "\\frac"]));
    const user = userEvent.setup();
    render(<Harness />);
    const input = getInput();
    await user.click(input);
    await user.type(input, "\\");

    expect(optionNames().slice(0, 2)).toEqual(["\\sum", "\\frac"]);
    expect(screen.getAllByRole("option")[0]?.querySelector(".katex")).not.toBeNull();
  });

  it("accepts a candidate clicked with the mouse", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const input = getInput();
    await user.click(input);
    await user.type(input, "\\sqr");
    await user.click(screen.getByRole("option"));

    expect(input.value).toBe("\\sqrt{}");
    expect(input.selectionStart).toBe(6);
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});
