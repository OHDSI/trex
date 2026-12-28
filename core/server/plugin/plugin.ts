import type { Express } from "express";
import { addPlugin as addFlowPlugin } from "./flow.ts";
import { addPlugin as addFunctionPlugin } from "./function.ts";
import { addTransformPlugin } from "./transform.ts";
import { addPlugin as addUIPlugin } from "./ui.ts";
import { addAgentsPlugin, agentsCoreMigrationTarget } from "./agents.ts";
import { TRUSTED_PLUGIN_SCOPES } from "./function.ts";
import {
  isTrustedScopeMemoryPlugin,
  normalizeMemoryValue,
  type MemoryEntry,
} from "./memory.ts";
import { mergeMemoryEntries, type SourceOwners } from "./memory-merge.ts";
import { addSkillsPlugin } from "./skills.ts";
import { collectDeclaredSkillPacks } from "./skill-packs.ts";
import { scanPluginDirectory, splitPathList } from "./utils.ts";
import { escapeSql } from "../lib/sql.ts";
import { waitForAttachedDatabase, waitForCoreMigrations } from "../lib/db-wait.ts";
import { type TrexDbHandle, withTrexDb } from "../lib/trex-db.ts";

// Accumulated across all plugins during a scan pass (see the `memory` case
// in addPlugin below): every `trex.memory` declaration, merged so multiple
// plugins can contribute sources to the same memory name (see
// memory-merge.ts). Each source is stamped with the declaring plugin's
// directory (MemorySource.pluginDir, see memory.ts) before merging, so an
// inline `dir` source always resolves against the plugin that declared it —
// even when a memory spans plugins in different directories that each
// contribute inline sources — see materializeSource in memory/importer.ts.
const MEMORY_ENTRIES: MemoryEntry[] = [];
const MEMORY_SOURCE_OWNERS: SourceOwners = new Map();

// Declared `trex.memory` NAMES only (not full entries — see MEMORY_ENTRIES
// above for those), used purely as an allow-list for agent-linked-memory
// validation (plugin/agents.ts's addAgentsPlugin/unknownMemoryLinks).
// Populated in two ways:
//  1. A pre-pass (collectDeclaredMemoryNames, run once at the top of
//     initPlugins, BEFORE any plugin is dispatched) that scans every
//     discovered plugin's package.json across all PLUGINS_DEV_PATH/
//     PLUGINS_PATH directories. Needed because dispatch order is:
//     WITHIN one plugin's own trex block, agents (orderRank 5) sort before
//     memory (6); but ACROSS different plugins, scanAndRegister dispatches
//     each plugin's whole trex block as it's found on disk — an
//     agents-declaring plugin can be (and often is) a completely different
//     plugin from the one declaring the memory it links, and may be scanned
//     first. Without the pre-pass, addAgentsPlugin would see an empty
//     allow-list for a memory that's perfectly valid but just not processed
//     yet, and incorrectly skip the agent.
//  2. Incrementally, in the `memory` case below (dynamic registration via
//     registerFromPath happens after boot's pre-pass already ran).
const DECLARED_MEMORY_NAMES: Set<string> = new Set();

async function collectDeclaredMemoryNames(rawPaths: string[]): Promise<void> {
  for (const rawPath of rawPaths) {
    for (const dir of splitPathList(rawPath)) {
      const scanned = await scanPluginDirectory(dir);
      for (const { pkg } of scanned) {
        const memoryValue = pkg?.trex?.memory;
        if (memoryValue === undefined) continue;
        // Same trusted-scope requirement as the `memory` dispatch case below
        // (which reports the skip loudly) — an untrusted plugin's names must
        // not enter the allow-list via this pre-pass either.
        if (!isTrustedScopeMemoryPlugin(pkg?.name ?? "")) continue;
        try {
          for (const e of normalizeMemoryValue(memoryValue)) {
            DECLARED_MEMORY_NAMES.add(e.name);
          }
        } catch {
          // Invalid `trex.memory` declaration — surfaces with a real error
          // in the actual scan/dispatch pass below; don't double-report
          // here, and don't let a bad manifest abort the whole pre-pass.
        }
      }
    }
  }
}

interface ActivePluginEntry {
  name: string;
  version: string;
  source: "dev" | "npm";
  registeredAt: Date;
  // The plugin's `trex` config block (pkg.trex). Retained so the D2E_COMPAT
  // layer can mirror the active registry into the legacy `trex.plugins` table
  // that d2e's jobplugins/DataModelFlowService read (payload->'flow'->'flows').
  trexConfig?: unknown;
}

interface MigrationTarget {
  name: string;
  path: string;
  schema: string;
  database: string;
}

const CORE_MIGRATION_FILE_RE = /^V\d+__.+\.sql$/i;

/**
 * Count the core `trexdb` migration files (src/main.rs's SCHEMA_DIR) so
 * applyMigrations knows how many rows refinery_schema_history should end up
 * with once the core migration finishes. Falls back to 1 (the minimum any
 * real core migration run would produce) if the directory can't be read —
 * e.g. this node doesn't ship the core schema at all.
 */
async function countCoreMigrationFiles(): Promise<number> {
  const schemaDir = Deno.env.get("SCHEMA_DIR") || "/usr/src/core/schema";
  try {
    let count = 0;
    for await (const entry of Deno.readDir(schemaDir)) {
      if (entry.isFile && CORE_MIGRATION_FILE_RE.test(entry.name)) count++;
    }
    return count;
  } catch {
    return 1;
  }
}

export class Plugins {
  static activeRegistry: Map<string, ActivePluginEntry> = new Map();
  // Migration targets collected from plugins that declare a `migrations` config.
  // Applied at boot by applyMigrations(); also consumed by the runPluginMigrations
  // GraphQL mutation so the admin "run migrations" action covers plugins too.
  static migrationTargets: MigrationTarget[] = [];

  private static async addPlugin(
    app: Express,
    dir: string,
    pkg: any,
    shortName: string,
    fullName: string,
    source: "dev" | "npm",
    // True when this call came from registerFromPath (a live devx registration,
    // or the boot-time re-register of a devx.apps row) rather than the
    // boot-time directory scan of PLUGINS_DEV_PATH/PLUGINS_PATH. `source` alone
    // can't tell these apart — registerFromPath always passes "dev", the same
    // value the PLUGINS_DEV_PATH scan uses — so this is a separate, explicit
    // flag. See d2e-worker-env.ts's runtimeRegistered for why it matters: a
    // devx app's self-declared package.json name is not something trex vetted.
    runtimeRegistered: boolean
  ) {
    try {
      if (!pkg.trex || typeof pkg.trex !== "object") {
        console.log(
          `Plugin ${fullName} has no trex config — skipping registration`
        );
        return;
      }
      // Express matches handlers in registration order. UI static routes must
      // register BEFORE function `app.all(...)` catch-alls so that when a UI
      // and a function share the same URL prefix (e.g. `/plugins/<scope>/notes`
      // for the UI and `/plugins/<scope>/notes/list` for a function), the UI's
      // express.static handler gets a chance to serve real files first and
      // falls through (via next()) for paths that don't exist on disk — letting
      // the function handle them. If functions registered first, the catch-all
      // would shadow every UI request and the static assets would never serve.
      const trexEntries = Object.entries(pkg.trex);
      const orderRank = (k: string): number => {
        switch (k) {
          case "ui": return 0;
          case "transform": return 1;
          case "functions": return 2;
          case "flow": return 3;
          case "skills": return 4;
          case "agents": return 5;
          case "memory": return 6;
          default: return 7;
        }
      };
      const sortedEntries = trexEntries.slice().sort(
        (a, b) => orderRank(a[0]) - orderRank(b[0])
      );
      for (const [key, value] of sortedEntries) {
        switch (key) {
          case "functions":
            addFunctionPlugin(app, value, dir, fullName, runtimeRegistered);
            break;
          case "ui":
            addUIPlugin(app, value, dir, fullName);
            break;
          case "flow":
            addFlowPlugin(value);
            break;
          case "transform":
            addTransformPlugin(app, value, dir, shortName);
            break;
          case "migrations":
            Plugins.registerMigrations(dir, shortName, value);
            break;
          case "provision":
            // Already collected and run by the pre-pass in index.ts, before this
            // scan — the roles it creates are what the plugins below connect as.
            break;
          case "agents":
            await addAgentsPlugin(app, value, dir, fullName, DECLARED_MEMORY_NAMES, runtimeRegistered);
            if (!Plugins.migrationTargets.some((t) => t.name === "agents-core")) {
              Plugins.migrationTargets.push(await agentsCoreMigrationTarget());
            }
            break;
          case "skills":
            await addSkillsPlugin(app, value, dir, fullName);
            break;
          case "memory": {
            // Same trust requirement as agents (agents.ts's
            // isTrustedScopeAgentsPlugin): memory names become Postgres
            // schemas served by the shared worker, so an untrusted plugin
            // must not be able to declare (or feed sources into) one.
            if (!isTrustedScopeMemoryPlugin(fullName)) {
              console.error(
                `plugins: memory declarations from ${fullName} skipped — trex.memory requires a trusted scope (${TRUSTED_PLUGIN_SCOPES.join(", ")})`,
              );
              break;
            }
            // Collect only — the proxy/gbrain/provisioning start once, after
            // the full plugin scan, so a shared brain fed by multiple
            // plugins (see MEMORY_SOURCE_OWNERS above) sees every source
            // before gbrain is warmed up.
            const entries = normalizeMemoryValue(value);
            for (const e of entries) {
              DECLARED_MEMORY_NAMES.add(e.name);
              for (const src of e.sources) {
                src.pluginDir = dir;
              }
            }
            mergeMemoryEntries(MEMORY_ENTRIES, entries, fullName, MEMORY_SOURCE_OWNERS);
            break;
          }
          default:
            console.log(`Unknown plugin type: ${key}`);
        }
      }
      Plugins.activeRegistry.set(shortName, {
        name: fullName,
        version: pkg.version,
        source,
        registeredAt: new Date(),
        trexConfig: pkg.trex,
      });
    } catch (e) {
      console.error("Failed to register plugin:", fullName, e);
    }
  }

  private static async scanAndRegister(
    app: Express,
    dir: string,
    source: "dev" | "npm"
  ) {
    const scanned = await scanPluginDirectory(dir);
    for (const { shortName, dir: pluginDir, pkg } of scanned) {
      const existing = Plugins.activeRegistry.get(shortName);
      if (existing) {
        console.log(
          `Skipping duplicate plugin ${shortName} from ${source} — already registered from ${existing.source}`
        );
        continue;
      }
      console.log(
        `Found plugin ${shortName} (v${pkg.version}) [${source}] in ${pluginDir}`
      );
      const fullName = pkg.name || shortName;
      // The boot-time directory scan (this method) is trusted: PLUGINS_DEV_PATH
      // and PLUGINS_PATH are operator-controlled mounts, not something a devx
      // user reaches at runtime. runtimeRegistered=false here regardless of
      // "dev" vs "npm".
      await Plugins.addPlugin(app, pluginDir, pkg, shortName, fullName, source, false);
      console.log(`Registered plugin ${shortName} [${source}]`);
    }
  }

  static async initPlugins(app: Express) {
    const devPath = Deno.env.get("PLUGINS_DEV_PATH") || "./plugins-dev";
    const pluginsPath = Deno.env.get("PLUGINS_PATH") || "./plugins";
    console.log("Scanning and registering plugins");

    // Must run before any plugin is dispatched — see DECLARED_MEMORY_NAMES's
    // doc comment above for why a single ordered scan/dispatch pass isn't
    // enough to validate agent-linked-memory references.
    await collectDeclaredMemoryNames([devPath, pluginsPath]);

    // Same pre-pass rationale as collectDeclaredMemoryNames directly above,
    // for `trex.skills` packs (see skill-packs.ts).
    await collectDeclaredSkillPacks([devPath, pluginsPath]);

    // PLUGINS_DEV_PATH / PLUGINS_PATH may be colon-separated PATH-style lists
    // (e.g. d2e uses /usr/src/plugins-dev:/usr/src/bundled-plugins:/usr/src/plugins),
    // so scan each entry. Dev paths have highest priority — scanned first.
    for (const p of splitPathList(devPath)) {
      await Plugins.scanAndRegister(app, p, "dev");
    }
    for (const p of splitPathList(pluginsPath)) {
      await Plugins.scanAndRegister(app, p, "npm");
    }

    console.log(
      `Plugin registration complete: ${Plugins.activeRegistry.size} plugins active`
    );

    // Apply any schema migrations declared by registered plugins. Without this,
    // a plugin's `migrations` config is silently ignored and its tables never
    // get created — surfacing later as "relation <schema>.<table> does not exist".
    await Plugins.applyMigrations();

    // Start the memory runtime once, after every plugin's `trex.memory` has
    // been collected (a memory can span plugins — see MEMORY_SOURCE_OWNERS).
    // Mounting is best-effort: a failure here is logged and swallowed so an
    // unrelated boot doesn't crash because the worker failed to stage or a
    // git source was temporarily unreachable (see gbrain-worker/mount.ts for
    // the per-source resilience within the mount itself).
    if (MEMORY_ENTRIES.length > 0) {
      try {
        const { mountMemoryWorker } = await import("../memory/gbrain-worker/mount.ts");
        await mountMemoryWorker(app, MEMORY_ENTRIES);
      } catch (e) {
        console.error("memory: worker mount failed:", e);
      }
    }
  }

  /**
   * Record a plugin's `migrations` config for later application. The config
   * shape is `{ schema: string, database?: string }`; SQL files live in the
   * plugin's `migrations/` subdirectory.
   */
  private static registerMigrations(dir: string, shortName: string, value: any) {
    const schema = value?.schema;
    if (!schema) {
      console.warn(`Plugin ${shortName}: migrations config missing "schema" — ignoring`);
      return;
    }
    Plugins.migrationTargets.push({
      name: shortName,
      path: `${dir}/migrations`,
      schema,
      database: value?.database || "_config",
    });
  }

  /**
   * Run pending migrations for every registered plugin migration target.
   * Idempotent — trex_migration_run_schema tracks applied versions — so it is
   * safe to call on every boot. Failures are logged but never crash startup.
   */
  static async applyMigrations(): Promise<void> {
    if (Plugins.migrationTargets.length === 0) return;
    try {
      await withTrexDb("memory", (conn) => Plugins.runMigrations(conn));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`Plugin migrations skipped: ${msg}`);
    }
  }

  private static async runMigrations(conn: TrexDbHandle): Promise<void> {
    // core/server is spawned by the trexas extension *before* the host attaches
    // the _config (Postgres) catalog and runs core migrations (src/main.rs loads
    // extensions, then ATTACHes _config). A plugin migration targeting an attached
    // catalog like _config can therefore run before that ATTACH lands and fail with
    // `Catalog "_config" does not exist` — and since applyMigrations runs once at
    // registration with no retry, the plugin's tables are then never created.
    // Wait for each non-memory target catalog to appear first. Bounded so a
    // genuinely missing catalog still surfaces as the per-target error below.
    const neededDatabases = [
      ...new Set(
        Plugins.migrationTargets
          .map((t) => t.database)
          .filter((d) => d && d !== "memory"),
      ),
    ];
    for (const db of neededDatabases) {
      const ready = await waitForAttachedDatabase(conn, db);
      if (!ready) {
        console.error(
          `Plugin migrations: catalog "${db}" not attached after timeout; dependent migrations may fail`,
        );
      }
    }
    // Being attached is not enough: src/main.rs runs the core `trexdb` migration
    // against the same attached catalog concurrently with the plugin migrations
    // below, and Postgres can deadlock the two transactions against each other on
    // pg_class. Wait for the core migration to actually finish (its migration
    // count landed in refinery_schema_history) before racing it with DDL of our
    // own. A missed wait is logged but never aborts boot, matching the
    // attach-wait behavior above.
    const expectedCoreMigrations = await countCoreMigrationFiles();
    // The grace short-circuit exists only for nodes that never run the core
    // migration. src/main.rs's is_data_node() falls back to TRUE when
    // SWARM_CONFIG (or SWARM_NODE) is unset, i.e. standalone — the shape d2e
    // runs in. There the core migration is guaranteed, so never short-circuit:
    // bailing out early would hand back exactly the deadlock this wait exists
    // to prevent. Only a real swarm config keeps the heuristic.
    const standalone = Deno.env.get("SWARM_CONFIG") === undefined;
    const graceMs = standalone ? Number.POSITIVE_INFINITY : 5_000;
    for (const db of neededDatabases) {
      const start = Date.now();
      const ready = await waitForCoreMigrations(conn, db, expectedCoreMigrations, {
        graceMs,
      });
      const waitedMs = Date.now() - start;
      if (!ready) {
        console.error(
          `Plugin migrations: core migrations on catalog "${db}" did not finish after timeout; proceeding anyway (may race)`,
        );
      } else if (waitedMs > 100) {
        console.log(
          `Plugin migrations: waited ${waitedMs}ms for core migrations to finish on catalog "${db}"`,
        );
      }
    }
    for (const t of Plugins.migrationTargets) {
      try {
        const sql = `SELECT version, name, status FROM trex_migration_run_schema('${escapeSql(t.path)}', '${escapeSql(t.schema)}', '${escapeSql(t.database)}')`;
        const result = await conn.execute(sql, []);
        const rows = result?.rows || result || [];
        const applied = rows.filter((r: any) => (r.status ?? r[2]) === "applied").length;
        console.log(
          `Plugin ${t.name}: ${applied} migration(s) applied to schema "${t.schema}" (${rows.length} total)`
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`Plugin ${t.name}: migration failed for schema "${t.schema}": ${msg}`);
      }
    }
  }

  /**
   * Dynamically register a plugin from a directory path.
   * The directory must contain a package.json with a `trex` config section.
   * Used by devx to register D2E app functions at runtime.
   */
  static async registerFromPath(app: Express, dir: string): Promise<{ ok: boolean; name?: string; error?: string }> {
    try {
      const pkgJsonPath = `${dir}/package.json`;
      const pkg = JSON.parse(await Deno.readTextFile(pkgJsonPath));
      const shortName = pkg.name?.includes("/")
        ? pkg.name.split("/").pop()
        : pkg.name || dir.split("/").pop();

      if (!pkg.trex || typeof pkg.trex !== "object") {
        return { ok: false, error: `No trex config in ${pkgJsonPath}` };
      }

      const existing = Plugins.activeRegistry.get(shortName);
      if (existing) {
        return { ok: true, name: shortName };
      }

      const fullName = pkg.name || shortName;
      console.log(`Dynamic register: ${shortName} from ${dir}`);
      // Runtime registration (an HTTP call, or index.ts re-registering a
      // devx.apps row at boot) — never the trusted boot-time scan. The
      // plugin's package.json name is self-declared and unvetted, so it must
      // not be trusted for the service-role key grant (see d2e-worker-env.ts).
      await Plugins.addPlugin(app, dir, pkg, shortName, fullName, "dev", true);
      console.log(`Registered dynamic plugin ${shortName}`);
      return { ok: true, name: shortName };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("Dynamic plugin registration failed for:", dir, msg);
      return { ok: false, error: msg };
    }
  }

  static getActivePlugins(): Map<string, ActivePluginEntry> {
    return Plugins.activeRegistry;
  }
}
