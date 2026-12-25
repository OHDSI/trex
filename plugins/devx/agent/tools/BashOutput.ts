// Thin wrapper over the background-process tools in functions/tools/bg_process.ts.
import { wrap } from "../lib/context.ts";
import { bashOutputTool } from "../../functions/tools/bg_process.ts";

export default wrap({
  description: bashOutputTool.description,
  schema: bashOutputTool.parameters,
  execute: bashOutputTool.execute,
  modifiesState: bashOutputTool.modifiesState,
  defaultConsent: bashOutputTool.defaultConsent,
});
