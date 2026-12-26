import { assertEquals } from "jsr:@std/assert";
import { parseIpynb, serializeIpynb } from "./src/utils/serialization.ts";

Deno.test("editing code preserves other cells and notebook metadata", () => {
  const input = {
    nbformat: 4, nbformat_minor: 5,
    metadata: { custom: 42, kernelspec: { name: "custom", display_name: "Custom", language: "python" } },
    cells: [
      { id: "a", cell_type: "raw", metadata: { tags: ["keep"] }, source: "raw" },
      { id: "b", cell_type: "markdown", metadata: {}, attachments: { img: { "image/png": "AA==" } }, source: "img" },
      { id: "c", cell_type: "code", metadata: { other: 1 }, outputs: [], execution_count: null, source: "1" },
    ],
  };
  const data = parseIpynb(JSON.stringify(input));
  data.cells[2].source = "2";
  input.cells[2].source = "2";
  assertEquals(JSON.parse(serializeIpynb(data)), input);
});
