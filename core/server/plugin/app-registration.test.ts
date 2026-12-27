import { assertEquals } from "jsr:@std/assert";
import { approveApp, registerApprovedApps, resolveAppDir } from "./app-registration.ts";

async function workspace() {
  const root = await Deno.realPath(await Deno.makeTempDir());
  const ws = `${root}/ws`;
  for (const d of [`${ws}/u/app`, `${ws}/u/bare`, `${root}/elsewhere`]) await Deno.mkdir(d, { recursive: true });
  for (const d of [`${ws}/u/app`, `${root}/elsewhere`]) await Deno.writeTextFile(`${d}/package.json`, "{}");
  await Deno.symlink(`${root}/elsewhere`, `${ws}/u/linked`);
  return { root, ws };
}

Deno.test("resolveAppDir reports where a directory really is", async () => {
  const { root, ws } = await workspace();
  assertEquals(await resolveAppDir(`${ws}/u/app`, [ws]), { dir: `${ws}/u/app`, contained: true });
  assertEquals(await resolveAppDir(`${ws}/u/linked`, [ws]), { dir: `${root}/elsewhere`, contained: false });
  assertEquals(await resolveAppDir(`${ws}/../elsewhere`, [ws]), { dir: `${root}/elsewhere`, contained: false });
  assertEquals(await resolveAppDir(`${ws}/missing`, [ws]), null);
});

Deno.test("registerApprovedApps serves approved apps inside the workspace only", async () => {
  const { root, ws } = await workspace();
  let sql = "";
  const seen: string[] = [];
  const paths = ["u/app", "u/bare", "u/linked", "../elsewhere", `${root}/elsewhere`, "gone"];
  const count = await registerApprovedApps(
    (q) => {
      sql = q;
      return Promise.resolve({ rows: paths.map((path, i) => ({ id: String(i), path })) });
    },
    (dir) => {
      seen.push(dir);
      return Promise.resolve({ ok: true });
    },
    ws,
  );
  assertEquals([count, seen], [1, [`${ws}/u/app`]]);
  assertEquals(sql.includes("registered_path = path"), true);
});

Deno.test("approveApp records the path an app was registered with", async () => {
  const { ws } = await workspace();
  const updates: unknown[][] = [];
  await approveApp((q, params) => {
    if (q.startsWith("UPDATE")) updates.push(params ?? []);
    return Promise.resolve({ rows: [{ id: "a", path: "u/app" }, { id: "b", path: "u/bare" }] });
  }, `${ws}/u/app`, ws);
  assertEquals(updates, [["a", "u/app"]]);
});
