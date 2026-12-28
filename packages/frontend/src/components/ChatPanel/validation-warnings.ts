import type { ValidationWarning } from "../../services/transport.js";

/** Replace one report without erasing another page or the other checker. */
export function updateValidationWarnings(previous: ValidationWarning[], incoming: ValidationWarning): ValidationWarning[] {
  const rest = previous.filter(old => old.node_id !== incoming.node_id
    || (old.filename !== undefined && incoming.filename !== undefined && old.filename !== incoming.filename)
    || (old.source ?? "html") !== (incoming.source ?? "html"));
  return incoming.errors.length === 0 || incoming.status === "passed" || incoming.status === "fixed"
    ? rest : [...rest, incoming];
}
