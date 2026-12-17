import { describe, it, expect, vi, beforeEach } from "vitest";
import { apiFindMovedTarget, apiListOperations } from "./operations.js";

function opView(over: Record<string, unknown> = {}) {
  return {
    operation: {
      operation_id: "op-1",
      type: "move",
      status: "completed",
      source_map_id: "map-a",
      target_map_id: "map-b",
      objects: [{ source_id: "function", target_id: "function", pages: {} }],
      ...over,
    },
    source_map_name: "数学",
    target_map_name: "函数专题",
    has_preview: false,
    preview: null,
  };
}

describe("operations api P2-2", () => {
  const request = vi.fn();

  beforeEach(() => {
    request.mockReset();
  });

  it("apiListOperations 拼查询串", async () => {
    request.mockResolvedValue({ operations: [], total: 0 });
    await apiListOperations("u1", { type: "move", status: "completed", map_id: "map-a", limit: 200 }, { request } as never);
    expect(request).toHaveBeenCalledWith(
      "maps:operationList",
      expect.objectContaining({
        _url: "/api/users/u1/maps/operations?status=completed&type=move&map_id=map-a&limit=200",
      }),
    );
  });

  it("apiFindMovedTarget 命中最新一条并取文件名映射", async () => {
    request.mockResolvedValue({
      operations: [
        opView({
          operation_id: "op-new",
          objects: [{ source_id: "function", target_id: "function-n2", pages: { "intro.html": "intro.html" } }],
        }),
        opView({ operation_id: "op-old" }),
      ],
      total: 2,
    });
    const found = await apiFindMovedTarget(
      "u1",
      { fromMapId: "map-a", nodeId: "function", sourceFile: "intro.html" },
      { request } as never,
    );
    expect(found).toEqual({
      targetMapId: "map-b",
      targetMapName: "函数专题",
      targetNodeId: "function-n2",
      targetFile: "intro.html",
      operationId: "op-new",
    });
  });

  it("apiFindMovedTarget 无命中返回 null（源图不符/节点不符）", async () => {
    request.mockResolvedValue({
      operations: [opView({ source_map_id: "map-x" }), opView({ objects: [{ source_id: "other", target_id: "other", pages: {} }] })],
      total: 2,
    });
    const found = await apiFindMovedTarget(
      "u1",
      { fromMapId: "map-a", nodeId: "function" },
      { request } as never,
    );
    expect(found).toBeNull();
  });
});
