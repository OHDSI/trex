// Thin wrapper over the legacy devx applyPatchTool.
// Internals live in functions/tools/apply_patch.ts — imported, never copied.
import { wrap } from "../lib/context.ts";
import { applyPatchTool } from "../../functions/tools/apply_patch.ts";

export default wrap({
  description: applyPatchTool.description,
  schema: applyPatchTool.parameters,
  execute: applyPatchTool.execute,
  modifiesState: applyPatchTool.modifiesState,
  defaultConsent: applyPatchTool.defaultConsent,
});
