import { it } from "node:test";
import assert from "node:assert/strict";
import { explicitlyRequestsSystemLearning } from "./intent.js";

it("只对明确系统学习的请求兜底", () => {
  assert.equal(explicitlyRequestsSystemLearning("我想系统的学习一下力学"), true);
  assert.equal(explicitlyRequestsSystemLearning("系统学习力和重力"), true);
  assert.equal(explicitlyRequestsSystemLearning("精讲重力"), false);
  assert.equal(explicitlyRequestsSystemLearning("不想系统学习，只讲重力"), false);
});
