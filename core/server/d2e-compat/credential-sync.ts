import { syncTrexDatabaseManager } from "./dbm-sync.ts";
import { syncPrefectDatabaseCredentials } from "./prefect-sync.ts";

// Publish a fresh registry on every attempt. Never enqueue a password or replay
// a snapshot captured before a later edit. One pending retry covers all writes.
export function registryPublisher(
  native: typeof syncTrexDatabaseManager,
  prefect: typeof syncPrefectDatabaseCredentials,
  schedule: (fn: () => void, delay: number) => void = (fn, delay) => { setTimeout(fn, delay); },
) {
  let active = Promise.resolve(true);
  let pending = false;
  let failures = 0;
  function publish(): Promise<boolean> {
    active = active.then(async () => {
      const [manager, flows] = await Promise.allSettled([native(), prefect()]);
      const ok = manager.status === "fulfilled" && manager.value !== "failed" &&
        flows.status === "fulfilled" && flows.value !== "failed";
      if (ok) {
        failures = 0;
      } else if (!pending) {
        pending = true;
        const delay = Math.min(60000, 1000 * 2 ** Math.min(failures++, 6));
        console.warn(`[d2e-compat] registry update pending, retry in ${delay} ms`);
        schedule(() => {
          pending = false;
          if (failures) void publish();
        }, delay);
      }
      return ok;
    });
    return active;
  }
  return publish;
}

export const publishRegistry = registryPublisher(syncTrexDatabaseManager, syncPrefectDatabaseCredentials);
