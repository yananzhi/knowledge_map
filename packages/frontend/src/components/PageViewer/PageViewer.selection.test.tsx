import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { PageViewer } from "./PageViewer.js";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import {
  getSelectionAskSnapshot,
  resetSelectionAskStore,
} from "../../services/selection/selection-ask-store.js";

vi.mock("../../contexts/DeploymentModeContext.js", () => ({
  useDeploymentMode: () => "server",
}));

vi.mock("../../services/api/index.js", () => ({
  getDefaultBaseUrl: () => "",
  setDefaultTransport: vi.fn(),
}));

const bridgePayload = {
  kind: "contextmenu",
  text: "大气压强产生的原因是空气受到重力作用",
  truncated: false,
  pageTitle: "大气压强",
  location: {
    headingPath: ["大气压强", "一、大气压强的存在"],
    blockTag: "p",
    blockIndex: 2,
    startOffset: 412,
    endOffset: 438,
    viewportRatio: 0.38,
  },
  rect: { left: 20, top: 30, right: 220, bottom: 50, width: 200, height: 20 },
  point: { x: 60, y: 40 },
};

function dispatchSelectionMessage(payload: unknown) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { action: "selection_context", payload },
        origin: window.location.origin,
      }),
    );
  });
}

function renderViewer(device: DeviceType = "desktop") {
  return render(
    <DeviceContext.Provider value={device}>
      <PageViewer url="/api/pages/test-user/node-a/intro.html" />
    </DeviceContext.Provider>,
  );
}

describe("PageViewer selection_context bridge messages", () => {
  beforeEach(() => resetSelectionAskStore());
  afterEach(() => resetSelectionAskStore());

  it("opens the selection menu on desktop contextmenu payload", () => {
    renderViewer();
    dispatchSelectionMessage(bridgePayload);
    const snapshot = getSelectionAskSnapshot();
    expect(snapshot).not.toBeNull();
    expect(snapshot!.mode).toBe("menu");
    expect(snapshot!.anchor).toMatchObject({ x: 60, y: 40 });
    expect(snapshot!.context.source).toMatchObject({
      type: "page",
      nodeId: "node-a",
      htmlFile: "intro.html",
      pageTitle: "大气压强",
    });
    expect(snapshot!.context.location.headingPath).toEqual(["大气压强", "一、大气压强的存在"]);
    expect(snapshot!.context.text).toBe("大气压强产生的原因是空气受到重力作用");
  });

  it("ignores selectionchange payloads on desktop but shows pill on mobile", () => {
    renderViewer("desktop");
    dispatchSelectionMessage({ ...bridgePayload, kind: "selection", point: undefined });
    expect(getSelectionAskSnapshot()).toBeNull();

    resetSelectionAskStore();
    renderViewer("mobile");
    dispatchSelectionMessage({ ...bridgePayload, kind: "selection", point: undefined });
    const snapshot = getSelectionAskSnapshot();
    expect(snapshot).not.toBeNull();
    expect(snapshot!.mode).toBe("pill");
  });

  it("closes the menu when the iframe reports selection_dismiss (outside tap / right-click elsewhere)", () => {
    renderViewer();
    dispatchSelectionMessage(bridgePayload);
    expect(getSelectionAskSnapshot()).not.toBeNull();
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { action: "selection_dismiss" },
          origin: window.location.origin,
        }),
      );
    });
    expect(getSelectionAskSnapshot()).toBeNull();
  });

  it("ignores malformed bridge payloads", () => {
    renderViewer();
    dispatchSelectionMessage({ kind: "contextmenu", text: "" });
    expect(getSelectionAskSnapshot()).toBeNull();
  });
});
