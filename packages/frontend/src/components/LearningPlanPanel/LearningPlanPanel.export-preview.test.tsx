import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import type { LearningPlan, LearningPlanSummary, ShareExportPreview } from "@knowledge-world/shared";
import { LearningPlanPanel } from "./LearningPlanPanel.js";

const mocks = vi.hoisted(() => ({
  apiPreviewLearningPlanExport: vi.fn(),
  apiExportLearningPlan: vi.fn(),
}));

const summary: LearningPlanSummary = {
  id: "p1",
  goal: "目标",
  goal_concept: "概念",
  status: "active",
  created_at: "2026-09-25T00:00:00.000Z",
  updated_at: "2026-09-25T01:00:00.000Z",
  progress: { done_concepts: 0, total_concepts: 0 },
  next: null,
};

const detail: LearningPlan = {
  _version: 1,
  id: "p1",
  goal: "目标",
  goal_concept: "概念",
  status: "active",
  created_at: "2026-09-25T00:00:00.000Z",
  updated_at: "2026-09-25T01:00:00.000Z",
  overview: { purpose: "测试", status: "done" },
  prerequisites: [],
  concepts: [],
  applications: [],
  extensions: [],
};

const preview: ShareExportPreview = {
  root_id: "plan:p1",
  link_mode: "keep",
  package_digest: "b".repeat(64),
  node_count: 0,
  html_count: 0,
  note_count: 0,
  note_asset_count: 0,
  missing_note_assets: 0,
  external_note_images: 0,
  link_count: 0,
  materialized_count: 0,
  skeleton_count: 0,
  entry_count: 2,
  total_bytes: 321,
  plan_id: "p1",
  with_pages: true,
  page_count: 0,
  dead_links: 0,
  downgraded: true,
};

vi.mock("../../services/api/index.js", () => ({
  apiListLearningPlans: vi.fn(() => Promise.resolve([summary])),
  apiGetLearningPlan: vi.fn(() => Promise.resolve(detail)),
  apiAdvanceLearningPlan: vi.fn(() => Promise.resolve({ plan: null, next: null })),
  apiExportLearningPlan: mocks.apiExportLearningPlan,
  apiPreviewLearningPlanExport: mocks.apiPreviewLearningPlanExport,
}));

vi.mock("../../contexts/DeviceContext.js", () => ({ useIsMobile: () => false }));
vi.mock("../../services/config.js", () => ({ getUserId: () => "testuser" }));

let anchorClick: ReturnType<typeof vi.fn>;

beforeEach(() => {
  mocks.apiPreviewLearningPlanExport.mockReset().mockResolvedValue(preview);
  mocks.apiExportLearningPlan.mockReset().mockResolvedValue({
    blob: new Blob(["zip"]),
    filename: "p1-plan.zip",
    note: null,
    deadLinks: 0,
  });
  URL.createObjectURL = vi.fn(() => "blob:mock-url");
  URL.revokeObjectURL = vi.fn();
  anchorClick = vi.fn();
  HTMLAnchorElement.prototype.click = anchorClick;
  vi.spyOn(window, "alert").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("LearningPlanPanel export preview", () => {
  it("previews first and exports with the preview digest after confirmation", async () => {
    render(<LearningPlanPanel open onClose={() => {}} />);
    await screen.findByTestId("plan-card-p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    fireEvent.click(screen.getByTestId("plan-export-pages-p1"));

    const dialog = await screen.findByTestId("export-preview-dialog");
    expect(dialog).toHaveTextContent("321");
    expect(mocks.apiExportLearningPlan).not.toHaveBeenCalled();
    expect(mocks.apiPreviewLearningPlanExport).toHaveBeenCalledWith("testuser", "p1", true);

    fireEvent.click(screen.getByTestId("export-preview-confirm"));
    await waitFor(() => {
      expect(mocks.apiExportLearningPlan).toHaveBeenCalledWith(
        "testuser",
        "p1",
        true,
        undefined,
        preview.package_digest,
      );
    });
    await waitFor(() => expect(anchorClick).toHaveBeenCalledOnce());
    expect(screen.queryByTestId("export-preview-dialog")).toBeNull();
  });

  it("does not download when the preview is cancelled", async () => {
    render(<LearningPlanPanel open onClose={() => {}} />);
    await screen.findByTestId("plan-card-p1");
    fireEvent.click(screen.getByTestId("plan-menu-p1"));
    fireEvent.click(screen.getByTestId("plan-export-p1"));
    await screen.findByTestId("export-preview-dialog");

    fireEvent.click(screen.getByTestId("export-preview-cancel"));

    expect(screen.queryByTestId("export-preview-dialog")).toBeNull();
    expect(mocks.apiExportLearningPlan).not.toHaveBeenCalled();
  });
});
