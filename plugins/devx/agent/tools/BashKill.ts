// Thin wrapper over the background-process tools in functions/tools/bg_process.ts.
import { wrap } from "../lib/context.ts";
import { bashKillTool } from "../../functions/tools/bg_process.ts";

export default wrap({
  description: bashKillTool.description,
  schema: bashKillTool.parameters,
  execute: bashKillTool.execute,
  modifiesState: bashKillTool.modifiesState,
  defaultConsent: bashKillTool.defaultConsent,
});
