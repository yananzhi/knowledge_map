import type { SubAgentSpec } from "./types.js";
import { PHYSICS_STATION_SKILL } from "../skills/physics-station/definition.js";

/** One isolated planning agent per knowledge point; it never writes the map. */
export const physicsOutlineSpec: SubAgentSpec = {
  type: "generic",
  readOnly: true,
  allowNesting: false,
  maxSteps: 1,
  buildSystemPrompt: (_input, extras) => {
    const inherited = extras?.skillSnapshot?.inherited.find((skill) => skill.name === "physics-station-teaching");
    return `你是物理知识点精讲的纲要规划者。本次只规划一个知识点，不创建页面。\n${inherited?.instructions ?? PHYSICS_STATION_SKILL.instructions}\n先分析这个知识点中需要逐步讲清的现象、成因、规律、公式和符号、关键条件、应用、易错与反直觉案例；按知识点实际内容选择，不机械套模板。不要为了减少页数把多个独立难点压成一页：如液体压强中深度 h 的确定和容器形状的影响，可以各有自己的学习目标。安排有针对性的练习和易错题，并在适合之处使用有趣且准确的科学或生活实例。只输出 JSON 对象：{"concept":"知识点原名","children":[{"id":"英文小写连字符ID","title":"标题","objective":"学习目标","scope":"内容范围"}]}。子节点按学习顺序排列，数量依据知识点内容决定，至少两个；ID 必须全局唯一。`;
  },
  buildUserPrompt: (input) => input.description,
  buildTools: () => ({}),
};
