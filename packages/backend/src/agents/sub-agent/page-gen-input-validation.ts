import { isValidNodeId } from "../path-guard.js";

const PSEUDO_NULL_STRINGS = new Set(["null", "undefined", "none", "nil", ""]);

export function isPseudoNullString(value: string): boolean {
  return PSEUDO_NULL_STRINGS.has(value.trim().toLowerCase());
}

export interface PageGenInputValidation {
  readonly missingFields: readonly string[];
  readonly invalidFields: readonly string[];
}

/** Shared required-field and node ID checks for planner and nested page-gen dispatch. */
export function validatePageGenTaskInputs(inputs: {
  readonly parentId?: string;
  readonly nodeId?: string;
}): PageGenInputValidation {
  const missingFields: string[] = [];
  const invalidFields: string[] = [];

  if (!inputs.parentId) missingFields.push("parentId");
  else if (isPseudoNullString(inputs.parentId)) invalidFields.push(`parentId "${inputs.parentId}"`);
  else if (inputs.parentId !== "root" && !isValidNodeId(inputs.parentId)) {
    invalidFields.push(`parentId "${inputs.parentId}"`);
  }

  if (!inputs.nodeId) missingFields.push("nodeId");
  else if (!isValidNodeId(inputs.nodeId)) invalidFields.push(`nodeId "${inputs.nodeId}"`);

  return { missingFields, invalidFields };
}
