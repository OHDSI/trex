// Serialize hot-reload worker (re)creation per servicePath. A forceCreate worker
// recompiles the function into the shared /var/tmp/sb-compile-trex/<fn> dir, so
// two parallel requests recreating the SAME function at once would race and
// clobber each other's build. Chain them per path so each waits its turn; the
// fetch runs once the worker exists. Bounded: one tail-promise per servicePath.
const _hotReloadGate = new Map<string, Promise<unknown>>();
export function serializeHotReload<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = _hotReloadGate.get(key) ?? Promise.resolve();
  const run = prev.then(task, task); // run after the previous holder settles (ok or error)
  _hotReloadGate.set(key, run.then(() => {}, () => {}));
  return run;
}

// Local D2E development only. WATCH is the original compose JSON map, keyed
// by the function's directory, not by the (possibly aliased) HTTP route.
export function watchEnabled(raw: string | undefined, plugin: string | undefined, fn: string): boolean {
  if (!raw || plugin?.split("/").pop() !== "d2e-functions") return false;
  try {
    const config = JSON.parse(raw);
    const name = fn?.split("/").find(Boolean);
    return config === true || (!!name && config?.[name] === true);
  } catch {
    return false;
  }
}

// Check on demand: bind mounts don't always forward filesystem events to
// containers. No timers or file descriptors remain when a function is idle.
async function sourceStamp(service: string, root: string, imports: string | null): Promise<string> {
  const entries: string[] = [];
  async function visit(path: string) {
    try {
      const info = await Deno.lstat(path);
      if (info.isDirectory) {
        const children = [];
        for await (const entry of Deno.readDir(path)) {
          if (entry.name === "node_modules" || entry.name === ".git" || entry.name.endsWith(".eszip")) {
            continue;
          }
          children.push(visit(path + "/" + entry.name));
        }
        await Promise.all(children);
      } else {
        entries.push(JSON.stringify([path, info.ino, info.size, info.mtime, info.ctime]));
      }
    } catch (err) {
      // Optional shared directories and files removed during an editor save.
      if (!(err instanceof Deno.errors.NotFound)) throw err;
    }
  }
  const paths = [service, root + "/_shared", root + "/deno.json", root + "/package.json"];
  if (imports && !imports.includes(":") && !imports.startsWith(service + "/")) paths.push(imports);
  await Promise.all(paths.map(visit));
  return entries.sort().join("\n");
}

// Run inside the DevX creation gate. The pool can return an older worker for
// the same servicePath after forceCreate, so keep the exact handle we built.
export class WatchedWorkers<T> {
  private current = new Map<string, { stamp: string; worker: T }>();

  acquire(
    path: string,
    root: string,
    imports: string | null,
    force: boolean,
    spawn: () => Promise<T>,
  ): Promise<T> {
    return serializeHotReload(path, async () => {
      const stamp = await sourceStamp(path, root, imports);
      const prev = this.current.get(path);
      if (!force && prev?.stamp === stamp) return prev.worker;
      this.current.delete(path);
      const worker = await spawn();
      this.current.set(path, { stamp, worker });
      return worker;
    });
  }

  invalidate(path: string, worker: T) {
    if (this.current.get(path)?.worker === worker) this.current.delete(path);
  }
}
