// Thin wrapper over the background-process tools in functions/tools/bg_process.ts.
import { wrap } from "../lib/context.ts";
import { bashStartTool } from "../../functions/tools/bg_process.ts";

export default wrap({
  description: bashStartTool.description,
  schema: bashStartTool.parameters,
  execute: bashStartTool.execute,
  modifiesState: bashStartTool.modifiesState,
  defaultConsent: bashStartTool.defaultConsent,
});
