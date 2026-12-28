import { WatchedWorkers, watchEnabled } from "./function-watch.ts";

function check(ok: boolean, message: string) {
  if (!ok) throw new Error(message);
}

Deno.test("WATCH is opt-in and scoped to D2E functions", () => {
  const plugin = "@data2evidence/d2e-functions";
  const map = '{"demo":true,"portal":false}';
  check(watchEnabled(map, plugin, "/demo"), "enabled directory");
  check(watchEnabled("true", plugin, "/portal"), "all local functions");
  check(!watchEnabled(map, plugin, "/portal"), "disabled directory");
  check(!watchEnabled(map, plugin, "/demo-other"), "exact match");
  check(!watchEnabled("true", "other", "/demo"), "unrelated plugin");
  for (const value of [undefined, "false", "{", '{"demo":"true"}']) {
    check(!watchEnabled(value, plugin, "/demo"), "invalid or disabled configuration");
  }
});

Deno.test("reuse until source changes, including atomic saves, deletions and shared files", async () => {
  const root = await Deno.makeTempDir();
  try {
    const path = root + "/demo";
    await Deno.mkdir(path + "/src", { recursive: true });
    const entry = path + "/src/index.ts";
    const imports = root + "/imports.json";
    await Deno.writeTextFile(entry, "v1");
    const pool = new WatchedWorkers<{ source: string }>();
    const get = () =>
      pool.acquire(path, root, imports, false, async () => ({
        source: await Deno.readTextFile(entry),
      }));
    const first = await get();
    await Deno.writeTextFile(root + "/other.ts", "unrelated");
    await Deno.writeTextFile(path + "/index.eszip", "bundle");
    check(await get() === first, "unchanged worker");
    await Deno.writeTextFile(entry, "edited");
    check((await get()).source === "edited", "nested edit");
    await Deno.writeTextFile(root + "/tmp", "replaced");
    await Deno.rename(root + "/tmp", entry);
    let prev = await get();
    check(prev.source === "replaced", "atomic save");
    await Deno.mkdir(root + "/_shared");
    for (const file of [root + "/_shared/helper.ts", imports, root + "/deno.json"]) {
      await Deno.writeTextFile(file, "{}");
      const next = await get();
      check(next !== prev, "added " + file);
      await Deno.remove(file);
      prev = await get();
      check(next !== prev, "removed " + file);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("concurrent requests rebuild once, recover from errors and respect invalidation", async () => {
  const root = await Deno.makeTempDir();
  try {
    const path = root + "/demo";
    await Deno.mkdir(path);
    const pool = new WatchedWorkers<number>();
    let builds = 0;
    let broken = false;
    const get = (force = false) =>
      pool.acquire(path, root, null, force, async () => {
        if (broken) throw new Error("bad source");
        await new Promise((resolve) => setTimeout(resolve, 5));
        return ++builds;
      });
    const first = await get();
    await Deno.writeTextFile(path + "/index.ts", "v2");
    const workers = await Promise.all(Array.from({ length: 8 }, () => get()));
    check(workers.every((w) => w === 2), "single rebuild");
    pool.invalidate(path, first);
    check(await get() === 2, "old request cannot evict a newer worker");
    pool.invalidate(path, 2);
    check(await get() === 3, "expired worker replaced");
    check(await get(true) === 4, "credential refresh");
    broken = true;
    await Deno.writeTextFile(path + "/index.ts", "broken");
    const [result] = await Promise.allSettled([get()]);
    check(result.status === "rejected", "failed build must not serve stale code");
    broken = false;
    check(await get() === 5, "failed build retried");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
