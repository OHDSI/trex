import { assertEquals } from "jsr:@std/assert";
import { flowWorkQueue } from "./flow.ts";

Deno.test("a flow without a workQueue is scheduled on the default queue", () => {
  assertEquals(flowWorkQueue({}, {}), "default");
});

Deno.test("a flow takes its plugin's workQueue", () => {
  assertEquals(flowWorkQueue({ workQueue: "studies" }, {}), "studies");
});

Deno.test("a flow's own workQueue wins over its plugin's", () => {
  assertEquals(flowWorkQueue({ workQueue: "studies" }, { workQueue: "etl" }), "etl");
});
