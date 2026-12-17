import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import type { ShareExportPreview } from "@knowledge-world/shared";
import { ExportPreviewDialog } from "./ExportPreviewDialog.js";

const preview: ShareExportPreview = {
  root_id: "root",
  link_mode: "keep",
  package_digest: "a".repeat(64),
  node_count: 3,
  html_count: 2,
  note_count: 1,
  note_asset_count: 2,
  missing_note_assets: 1,
  external_note_images: 1,
  link_count: 0,
  materialized_count: 0,
  skeleton_count: 0,
  entry_count: 6,
  total_bytes: 1234,
};

describe("ExportPreviewDialog", () => {
  it("shows the same-package counts and unresolved image warning", () => {
    render(
      <ExportPreviewDialog open preview={preview} onCancel={() => {}} onConfirm={() => {}} />,
    );
    const dialog = screen.getByTestId("export-preview-dialog");
    expect(dialog).toHaveTextContent("3");
    expect(dialog).toHaveTextContent("1234");
    expect(screen.getByTestId("export-preview-unresolved")).toHaveTextContent("1");
  });

  it("confirms or cancels and disables both while exporting", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const { rerender } = render(
      <ExportPreviewDialog open preview={preview} onCancel={onCancel} onConfirm={onConfirm} />,
    );
    fireEvent.click(screen.getByTestId("export-preview-confirm"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("export-preview-cancel"));
    expect(onCancel).toHaveBeenCalledTimes(1);
    rerender(
      <ExportPreviewDialog open preview={preview} exporting onCancel={onCancel} onConfirm={onConfirm} />,
    );
    expect(screen.getByTestId("export-preview-confirm")).toBeDisabled();
    expect(screen.getByTestId("export-preview-cancel")).toBeDisabled();
  });
});
