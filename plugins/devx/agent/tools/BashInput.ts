// Thin wrapper over the background-process tools in functions/tools/bg_process.ts.
import { wrap } from "../lib/context.ts";
import { bashInputTool } from "../../functions/tools/bg_process.ts";

export default wrap({
  description: bashInputTool.description,
  schema: bashInputTool.parameters,
  execute: bashInputTool.execute,
  modifiesState: bashInputTool.modifiesState,
  defaultConsent: bashInputTool.defaultConsent,
});
