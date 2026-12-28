// @ts-nocheck - Deno edge function
import { getAppWorkspacePath } from "../tools/workspace.ts";
import { createSseWriter } from "../sse.ts";
import { duckdb, escapeSql } from "../duckdb.ts";
import { SECURITY_REVIEW_SYSTEM_PROMPT, parseSecurityFindings } from "../security_review_prompt.ts";
import {
  CODE_REVIEW_SYSTEM_PROMPT,
  markDiffOverlap,
  parseCodeReviewFindings,
  parseCodeReviewOverall,
} from "../code_review_prompt.ts";
import { QA_REVIEW_SYSTEM_PROMPT, parseQaFindings } from "../qa_review_prompt.ts";
import { DESIGN_REVIEW_SYSTEM_PROMPT, parseDesignFindings } from "../design_review_prompt.ts";
import { DOCS_UPDATE_SYSTEM_PROMPT, parseDocsUpdateFindings } from "../docs_update_prompt.ts";
import { gitOps } from "../git.ts";
import { devServerManager } from "../dev_server.ts";
import { assertEncryptionMigrated, assertProviderConfigEncryptionMigrated, readProviderKey } from "../provider_key.ts";
import { isNoKeyProvider, removedProviderResponse } from "../provider_support.ts";
import { classifyCoderError } from "../error_codes.ts";
import { bearerFromRequest, denialSummary, runOnEve } from "../lib/eve_run.ts";
import {
  assessReviewCompletion,
  describeSharedChangeForReview,
  describeTargetForReview,
  hasNoChanges,
  previousFindingsContext,
  resolveReviewTarget,
  reviewTargetKey,
  resolveSharedChange,
  REVIEW_COMPLETION_INSTRUCTION,
} from "../task_review.ts";
import {
  browserlessRefusal,
  CODE_REVIEW_TOOLS,
  DESIGN_REVIEW_TOOLS,
  DOCS_UPDATE_TOOLS,
  QA_REVIEW_TOOLS,
  SECURITY_REVIEW_TOOLS,
} from "./review_tools.ts";

const EXCLUDED_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", ".venv", "venv",
  "__pycache__", ".cache", ".turbo", ".nuxt", "coverage",
]);

const CODE_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|json|env|yaml|yml|py|sql|html|css|vue|svelte)$/;

export async function handleSecurityRoutes(path, method, req, userId, sql, corsHeaders) {
  // POST /apps/:id/security/scan — fast npm audit + secret scan (unchanged)
  const scanMatch = path.match(/\/apps\/([^/]+)\/security\/scan$/);
  if (scanMatch && method === "POST") {
    const appId = scanMatch[1];
    const appCheck = await sql(`SELECT id FROM devx.apps WHERE id = $1 AND user_id = $2`, [appId, userId]);
    if (appCheck.rows.length === 0) {
      return Response.json({ error: "Not found" }, { status: 404, headers: corsHeaders });
    }

    const wsPath = getAppWorkspacePath(userId, appId);
    const findings = [];

    // Run npm audit
    try {
      const result = JSON.parse(await duckdb(
        `SELECT * FROM trex_devx_run_command('${escapeSql(wsPath)}', 'npm audit --json')`
      ));
      // `output` now carries stderr too (npm warnings); the JSON is on stdout.
      const output = result.stdout ?? result.output ?? "";
      try {
        const audit = JSON.parse(output);
        if (audit.vulnerabilities) {
          for (const [name, vuln] of Object.entries(audit.vulnerabilities)) {
            findings.push({
              severity: vuln.severity || "moderate",
              title: `Vulnerable dependency: ${name}`,
              description: `${vuln.via?.[0]?.title || vuln.via?.[0] || "Known vulnerability"}. Fix: ${vuln.fixAvailable ? "Update available" : "No fix available"}`,
            });
          }
        }
      } catch { /* not valid JSON */ }
    } catch { /* npm audit not available */ }

    // Basic secret scanning
    const secretPatterns = [
      { pattern: /(?:api[_-]?key|apikey)\s*[:=]\s*["'][a-zA-Z0-9]{20,}["']/i, title: "Hardcoded API key" },
      { pattern: /(?:password|passwd|pwd)\s*[:=]\s*["'][^"']{4,}["']/i, title: "Hardcoded password" },
      { pattern: /(?:secret|token)\s*[:=]\s*["'][a-zA-Z0-9]{20,}["']/i, title: "Hardcoded secret/token" },
      { pattern: /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/, title: "Private key in source" },
    ];

    async function scanDir(dir, depth = 0) {
      if (depth > 3) return;
      try {
        for await (const entry of Deno.readDir(dir)) {
          if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
          const fullPath = `${dir}/${entry.name}`;
          if (entry.isDirectory) {
            await scanDir(fullPath, depth + 1);
          } else if (entry.isFile && /\.(ts|tsx|js|jsx|json|env|yaml|yml)$/.test(entry.name)) {
            try {
              const content = await Deno.readTextFile(fullPath);
              const relPath = fullPath.replace(wsPath + "/", "");
              for (const sp of secretPatterns) {
                if (sp.pattern.test(content)) {
                  findings.push({
                    severity: "high",
                    title: sp.title,
                    description: `Potential ${sp.title.toLowerCase()} found`,
                    file: relPath,
                  });
                }
              }
            } catch { /* skip unreadable files */ }
          }
        }
      } catch { /* skip unreadable dirs */ }
    }

    await scanDir(wsPath);

    return Response.json({ findings }, { headers: corsHeaders });
  }

  // ── Agent-powered review (shared logic) ────────────────────────────

  async function runAgentReview(opts: {
    appId: string;
    systemPrompt: string;
    userMessage: string;
    parseFindings: (text: string) => { title: string; level: string; description: string }[];
    /** The review's overall verdict (code review: Codex-style correct/incorrect). */
    parseOverall?: (text: string) => Record<string, unknown> | null;
    /** The change the review was given — findings located outside it are
     * marked `inDiff: false` (pre-existing code, by the rubric). */
    reviewedChange?: { diff: string | null; untracked: string[] };
    table: string;
    eventPrefix: string;
    allowedTools: readonly string[];
    /** A claw task's worktree (task_review.ts's resolveReviewTarget) — the
     * review's tools then resolve there instead of the shared app workspace. */
    taskWorktree?: string;
    /** Response header naming what was reviewed, for callers like claw. */
    targetHeader?: Record<string, string>;
    /** task_review.ts's reviewTargetKey: stored on each finding, so the next
     * review is reminded only of findings from the same target. */
    targetKey?: string;
    /** The reviewed tree, so absolute finding paths match the diff. */
    reviewRoot?: string;
  }) {
    const targetKey = opts.targetKey ?? "shared";
    // Pre-flight provider gate. The model itself is now resolved inside the
    // eve devx agent (agent.ts's resolveModel, off the same rows) — this is
    // kept so a misconfigured provider fails the REQUEST with a usable message
    // instead of failing the turn halfway through a stream.
    await assertProviderConfigEncryptionMigrated(sql);
    const activePC = await sql(
      `SELECT provider, model, api_key, api_key_encrypted, api_key_iv, base_url FROM devx.provider_configs WHERE user_id = $1 AND is_active = true LIMIT 1`,
      [userId],
    );
    const providerRow = activePC.rows[0];
    // Which loop this review will run on — the refusal below turns on it.
    let resolvedProvider = providerRow?.provider;

    if (!providerRow) {
      // Legacy fallback. devx.settings carries the same encrypted-pair
      // columns as provider_configs (V16) now — resolved through
      // readProviderKey below, the same shape as the providerRow branch,
      // not a second, differently-shaped resolution.
      await assertEncryptionMigrated("settings", sql);
      const legacyResult = await sql(
        `SELECT provider, model, api_key, api_key_encrypted, api_key_iv, base_url, ai_rules, auto_approve, max_steps FROM devx.settings WHERE user_id = $1 LIMIT 1`,
        [userId],
      );
      const legacyRow = legacyResult.rows[0];
      if (!legacyRow) {
        return Response.json(
          { error: "AI provider not configured. Set your API key in Settings." },
          { status: 400, headers: corsHeaders },
        );
      }
      let resolvedLegacyApiKey;
      try {
        resolvedLegacyApiKey = await readProviderKey(legacyRow);
      } catch (err) {
        console.error("[devx] settings key read failed for agent review:", err instanceof Error ? err.message : err);
        const classified = classifyCoderError(err instanceof Error ? err.message : String(err));
        return Response.json(
          { error: classified.safe, code: classified.code },
          { status: 401, headers: corsHeaders },
        );
      }
      // Removed-engine rows are rejected on the provider NAME, ahead of the key
      // gate, exactly as in the providerRow branch below. The legacy row needs
      // its own gate call because it resolves its provider independently — a
      // devx.settings row still naming a deleted engine reaches this branch
      // whenever the user has no active provider_configs row.
      const removedLegacyProviderRejection = removedProviderResponse(legacyRow.provider, corsHeaders);
      if (removedLegacyProviderRejection) return removedLegacyProviderRejection;
      resolvedProvider = legacyRow.provider;
      // Only providers that genuinely authenticate without a stored key belong
      // in the shared waiver — see the providerRow branch below for why a removed
      // engine must never be waived past the key gate.
      if (!resolvedLegacyApiKey && !isNoKeyProvider(legacyRow.provider)) {
        return Response.json(
          { error: "AI provider not configured. Set your API key in Settings." },
          { status: 400, headers: corsHeaders },
        );
      }
    } else {
      // Resolve through the encryption helper before the no-key check, which
      // must run on the RESOLVED value (same as index.ts): api_key is NULL once
      // a row is encrypted, and a key gate reading the raw column would wave a
      // keyless row through to the agent's own resolveModel. A decrypt failure
      // must fail the request, never continue with an absent key.
      let resolvedApiKey;
      try {
        resolvedApiKey = await readProviderKey(providerRow);
      } catch (err) {
        // classifyCoderError's `safe` string is generic for the UI — log
        // the actual cause (e.g. a rotated DEVX_ENCRYPTION_KEY) so it's
        // diagnosable from the server log, not just a misleading UI message.
        console.error("[devx] provider key read failed for agent review:", err instanceof Error ? err.message : err);
        const classified = classifyCoderError(err instanceof Error ? err.message : String(err));
        return Response.json(
          { error: classified.safe, code: classified.code },
          { status: 401, headers: corsHeaders },
        );
      }
      // Removed-engine rows are rejected on the provider NAME, ahead of the key
      // gate — see index.ts's /stream read site for why the key gate alone is
      // not a structural guarantee (such a row WITH a key would pass it).
      const removedProviderRejection = removedProviderResponse(providerRow.provider, corsHeaders);
      if (removedProviderRejection) return removedProviderRejection;
      // Only providers that genuinely authenticate without a stored key belong
      // in the shared waiver (provider_support.ts, one definition for every
      // read site). A provider whose engine no longer exists must NOT be waived:
      // the model builder would route it to the OpenAI-compatible client, which
      // resolves an absent key from the worker's own OPENAI_API_KEY.
      if (!resolvedApiKey && !isNoKeyProvider(providerRow.provider)) {
        return Response.json(
          { error: "AI provider not configured. Set your API key in Settings." },
          { status: 400, headers: corsHeaders },
        );
      }
    }

    // Backstop for the routes' own early refusal above: a browser-dependent
    // review must never reach eve on the delegated path, whichever route added
    // it. Free here — the provider is already resolved.
    const refusal = browserlessRejection(opts.table, resolvedProvider);
    if (refusal) return refusal;

    // Fetch previous review for context
    let previousContext = "";
    try {
      const prevResult = await sql(
        `SELECT findings, created_at FROM devx.agent_results WHERE app_id = $1 AND user_id = $2 AND result_type = $3 ORDER BY created_at DESC LIMIT 10`,
        [opts.appId, userId, opts.table],
      );
      // The latest review of THIS target (several tasks of one app share the
      // table). Only the same target's findings, and for a change-scoped
      // review (code review) only those that were inside the change.
      for (const row of prevResult.rows) {
        const prevFindings = typeof row.findings === "string" ? JSON.parse(row.findings) : row.findings;
        if (!Array.isArray(prevFindings) || prevFindings.length === 0) continue;
        const sameTarget = prevFindings.some((f: any) => (f?.reviewTarget ?? "shared") === targetKey);
        if (!sameTarget) continue;
        previousContext = previousFindingsContext(prevFindings, row.created_at, {
          targetKey,
          changeScoped: !!opts.reviewedChange,
        });
        break;
      }
    } catch { /* ignore — first review */ }

    const fullUserMessage = `${opts.userMessage}${previousContext}${REVIEW_COMPLETION_INSTRUCTION}`;

    const stream = new ReadableStream({
      async start(controller) {
        // See ../sse.ts: enqueue on a closed controller throws, and this send is
        // called from the catch below whose controller.close() would then be
        // skipped, leaving the caller on a stream that never terminates.
        const writer = createSseWriter(controller, "devx review");
        const send = (data: any) => writer.send(data);

        try {
          send({ type: `${opts.eventPrefix}_progress`, message: "Starting review agent..." });

          // Create a send wrapper that forwards agent events as review progress
          let lastProgressTime = 0;
          const agentSend = (data: any) => {
            if (data.type === "chunk") {
              // Throttle progress updates to avoid overwhelming the client
              const now = Date.now();
              if (now - lastProgressTime > 2000) {
                send({ type: `${opts.eventPrefix}_progress`, message: "Analyzing..." });
                lastProgressTime = now;
              }
            } else if (data.type === "tool_call_start") {
              // Show which tool the agent is using
              const toolMessages: Record<string, string> = {
                Read: "Reading file...",
                Glob: "Exploring project structure...",
                Grep: "Searching codebase...",
                CodeSearch: "Searching code...",
                GitDiff: "Checking recent changes...",
                GitLog: "Reading git history...",
                GitStatus: "Checking git status...",
                BrowserNavigate: "Navigating to app...",
                BrowserClick: "Interacting with app...",
                BrowserFill: "Filling form...",
                BrowserGetText: "Reading page content...",
                BrowserScreenshot: "Taking screenshot...",
                BrowserEvaluate: "Running browser check...",
              };
              const msg = toolMessages[data.name] || `Using ${data.name}...`;
              send({ type: `${opts.eventPrefix}_progress`, message: msg });
            }
          };

          // An unattended eve session with no approver: the review's tools are
          // read-only, and anything in the hard escalate tier is denied outright
          // rather than parked on a gate nobody is watching. runOnEve declares
          // opts.allowedTools on the session row BEFORE the turn, which is what
          // makes the per-review allowlist actually restrict the tool set.
          const result = await runOnEve({
            userId,
            appId: opts.appId,
            prompt: fullUserMessage,
            skillContext: opts.systemPrompt,
            allowedTools: opts.allowedTools,
            // Validated again by the agent (session_scope.ts's
            // acceptDeclaredWorkspace) before any tool runs there.
            ...(opts.taskWorktree ? { workspacePathOverride: opts.taskWorktree } : {}),
            send: agentSend,
            sql,
            bearerToken: bearerFromRequest(req),
          });

          const parsed = opts.parseFindings(result.content || "");
          const marked = opts.reviewedChange
            ? markDiffOverlap(parsed, opts.reviewedChange.diff, opts.reviewedChange.untracked, opts.reviewRoot)
            : parsed;
          const findings = marked.map((f) => ({ ...f, reviewTarget: targetKey }));
          const overall = opts.parseOverall ? opts.parseOverall(result.content || "") : null;
          // An empty list from a run that never finished is NOT a clean
          // review: report it as an error and store nothing, so neither the
          // live caller nor a reload reads it as "no findings".
          // (An overall verdict alone does not make a run complete: the
          // completion marker still decides that.)
          const completion = assessReviewCompletion(result, findings.length);
          if (!completion.complete) {
            console.warn(`[devx] ${opts.table} review did not complete: ${completion.reason}`);
            send({
              type: `${opts.eventPrefix}_error`,
              error: `The review did not complete: ${completion.reason}.`,
              incomplete: true,
              reason: completion.reason,
            });
            writer.close();
            return;
          }
          // Deliberately NOT a _progress frame: onDone clears the progress line
          // the moment it arrives, so a denial sent that way is never displayed.
          // It rides the review object instead, which is also what reloads.
          const denialNotice = denialSummary(result.denials);
          if (denialNotice) console.warn(`[devx] ${opts.table} review: ${denialNotice}`);

          // Stored WITH the denials (V21): on the live wire alone, a reload
          // shows a clean-looking review that never had the tools it needed.
          const insertResult = await sql(
            `INSERT INTO devx.agent_results (app_id, user_id, result_type, findings, denials, overall)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, created_at`,
            [
              opts.appId,
              userId,
              opts.table,
              JSON.stringify(findings),
              JSON.stringify(result.denials),
              overall ? JSON.stringify(overall) : null,
            ],
          );

          send({
            type: `${opts.eventPrefix}_done`,
            review: {
              id: insertResult.rows[0].id,
              findings,
              created_at: insertResult.rows[0].created_at,
              denials: result.denials,
              ...(overall ? { overall } : {}),
            },
          });
        } catch (err) {
          send({ type: `${opts.eventPrefix}_error`, error: err.message });
        }

        writer.close();
      },
    });

    return new Response(stream, {
      headers: {
        ...corsHeaders,
        ...(opts.targetHeader ?? {}),
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  }

  // Helper: check app ownership
  async function checkApp(appId: string) {
    const appCheck = await sql(`SELECT id FROM devx.apps WHERE id = $1 AND user_id = $2`, [appId, userId]);
    return appCheck.rows.length > 0;
  }

  // Helper: get latest review by result type
  async function getLatestReview(appId: string, resultType: string) {
    const result = await sql(
      `SELECT id, findings, denials, overall, created_at FROM devx.agent_results WHERE app_id = $1 AND user_id = $2 AND result_type = $3 ORDER BY created_at DESC LIMIT 1`,
      [appId, userId, resultType],
    );
    return result.rows.length === 0 ? null : result.rows[0];
  }

  // Helper: build code context user message
  async function buildCodeReviewMessage(
    appId: string,
    prefix: string,
    wsPath = getAppWorkspacePath(userId, appId),
    opts: { changeScoped?: boolean } = {},
  ) {
    const files = await collectCodeFiles(wsPath);
    if (files.length === 0) {
      return null;
    }
    // Include the agreed plan when the workspace has one. Without it the reviewer cannot
    // tell "built what was asked" from "built something that compiles", so scope creep and
    // silently dropped requirements are invisible to it.
    let planSection = "";
    try {
      const plan = await findPlanDoc(wsPath);
      if (plan) {
        planSection = opts.changeScoped
          ? `\n\n## Agreed plan (${plan.path})\n\nCheck the change against this before reviewing quality. Flag scope creep only where the change clearly contradicts this plan or the task.\n\n${plan.content.slice(0, 12000)}`
          : `\n\n## Agreed plan (${plan.path})\n\nCheck the change against this before reviewing quality.\n\n${plan.content.slice(0, 12000)}`;
      }
    } catch {
      // no plan available — review proceeds without the scope check
    }
    const explore = opts.changeScoped
      ? "Use your tools (Read, Grep, Glob) to read the changed files and only as much of the code they affect as you need to judge the change — do not survey the rest of the codebase."
      : "Use your tools (Read, Grep, GitDiff, Glob) to explore the codebase in depth.";
    return `${prefix}${planSection}\n\nThe project has ${files.length} code files. ${explore} Here is a summary of the files for context:\n\n${files.map((f) => `- ${f.path} (${f.content.length} chars)`).join("\n")}`;
  }

  // Helper: what a code/security review runs against. A claw task names its
  // coder session ({"codeSessionId": ...}); the review then targets that
  // task's worktree, derived server-side (task_review.ts), never a path the
  // caller supplies. Returns a Response to send instead when it must not run.
  // With `sharedChange`, a shared-workspace target also names a change to
  // review (task_review.ts's resolveSharedChange) instead of "the codebase";
  // `change` is then whatever diff the review was given, for diff overlap.
  async function reviewTargetFor(appId: string, opts: { sharedChange?: boolean } = {}): Promise<
    { response: Response } | {
      workspacePath: string;
      taskWorktree?: string;
      context: string;
      header: Record<string, string>;
      change?: { diff: string | null; untracked: string[] };
      targetKey: string;
    }
  > {
    let body: Record<string, unknown> = {};
    try {
      const parsed = await req.json();
      if (parsed && typeof parsed === "object") body = parsed;
    } catch { /* no body — the shared workspace, as before */ }
    const target = await resolveReviewTarget({ userId, appId, codeSessionId: body.codeSessionId, sql });
    if (target.kind === "invalid") {
      return { response: Response.json({ error: target.error }, { status: 400, headers: corsHeaders }) };
    }
    if (target.kind === "shared") {
      const header: Record<string, string> = { "X-Devx-Review-Target": "shared" };
      if (target.note) header["X-Devx-Review-Target-Note"] = target.note;
      if (opts.sharedChange) {
        const change = await resolveSharedChange(target.path).catch(() => null);
        if (change) {
          header["X-Devx-Review-Change"] = change.kind;
          return {
            workspacePath: target.path,
            context: describeSharedChangeForReview(change),
            header,
            change: { diff: change.diff, untracked: change.untracked },
            targetKey: reviewTargetKey(target),
          };
        }
      }
      return { workspacePath: target.path, context: "", header, targetKey: reviewTargetKey(target) };
    }
    if (hasNoChanges(target)) {
      return {
        response: Response.json(
          {
            error: `No changes found to review on the task's worktree${target.branch ? ` (branch ${target.branch})` : ""}.`,
            code: "no_changes",
          },
          { status: 409, headers: corsHeaders },
        ),
      };
    }
    return {
      workspacePath: target.path,
      taskWorktree: target.path,
      context: describeTargetForReview(target),
      change: { diff: target.diff, untracked: target.untracked },
      targetKey: reviewTargetKey(target),
      header: { "X-Devx-Review-Target": "task-worktree", ...(target.branch ? { "X-Devx-Review-Branch": target.branch } : {}) },
    };
  }

  // Helper: build QA/Design review message with git diff and app URL.
  // Returns { error } on failure or { message, appUrl } on success.
  function browserlessRejection(reviewType: string, provider: string | null | undefined): Response | null {
    const refusal = browserlessRefusal(reviewType, provider);
    if (!refusal) return null;
    return Response.json({ error: refusal, code: "browser_tools_unavailable" }, { status: 400, headers: corsHeaders });
  }

  // Refuse BEFORE any precondition the refusal makes irrelevant. A browserless
  // QA review behind a stopped dev server otherwise answers "start the dev
  // server", and the user learns the real reason only on the retry. Reads the
  // provider NAME alone — the key gate still runs later, in runAgentReview.
  async function refuseBrowserlessReview(reviewType: string): Promise<Response | null> {
    const active = await sql(
      `SELECT provider FROM devx.provider_configs WHERE user_id = $1 AND is_active = true LIMIT 1`,
      [userId],
    );
    let provider = active.rows[0]?.provider;
    if (provider === undefined) {
      const legacy = await sql(`SELECT provider FROM devx.settings WHERE user_id = $1 LIMIT 1`, [userId]);
      provider = legacy.rows[0]?.provider;
    }
    return browserlessRejection(reviewType, provider);
  }

  async function buildBrowserReviewMessage(appId: string, prefix: string): Promise<{ error: string } | { message: string; appUrl: string }> {
    const wsPath = getAppWorkspacePath(userId, appId);

    // Get dev server status - require it to be running
    const serverStatus = await devServerManager.getStatus(userId, appId);
    if (serverStatus.status !== "running" || !serverStatus.port) {
      return { error: "Dev server must be running to perform this review. Start the dev server first." };
    }

    const appUrl = `http://localhost:${serverStatus.port}`;

    // Get git diff for change context
    let gitDiff = "";
    try {
      gitDiff = await gitOps.diff(wsPath);
    } catch { /* no git */ }

    // Get file list for context
    const files = await collectCodeFiles(wsPath);
    const fileList = files.map((f) => `- ${f.path}`).join("\n");

    let message = `${prefix}\n\n**App URL**: ${appUrl}\n\n`;
    if (gitDiff) {
      message += `**Recent Changes (git diff)**:\n\`\`\`\n${gitDiff.slice(0, 20000)}\n\`\`\`\n\n`;
    }
    message += `**Project Files**:\n${fileList}\n\nStart by navigating to ${appUrl} and testing the application.`;

    return { message, appUrl };
  }

  // ── POST /apps/:id/security/review ─────────────────────────────────

  const secReviewMatch = path.match(/\/apps\/([^/]+)\/security\/review$/);
  if (secReviewMatch && method === "POST") {
    const appId = secReviewMatch[1];
    if (!await checkApp(appId)) {
      return Response.json({ error: "Not found" }, { status: 404, headers: corsHeaders });
    }
    const t = await reviewTargetFor(appId);
    if ("response" in t) return t.response;
    const base = await buildCodeReviewMessage(appId, "Perform a thorough security review of this codebase. Use your tools to explore files, search for patterns, and check git history.", t.workspacePath);
    const userMessage = base && `${base}${t.context}`;
    if (!userMessage) {
      return Response.json({ error: "No code files found to review" }, { status: 400, headers: corsHeaders });
    }
    return runAgentReview({
      appId,
      systemPrompt: SECURITY_REVIEW_SYSTEM_PROMPT,
      userMessage,
      parseFindings: parseSecurityFindings,
      table: "security-review",
      eventPrefix: "review",
      allowedTools: SECURITY_REVIEW_TOOLS,
      taskWorktree: t.taskWorktree,
      targetHeader: t.header,
      targetKey: t.targetKey,
    });
  }

  // ── GET /apps/:id/security/reviews ─────────────────────────────────

  const secReviewsMatch = path.match(/\/apps\/([^/]+)\/security\/reviews$/);
  if (secReviewsMatch && method === "GET") {
    const appId = secReviewsMatch[1];
    if (!await checkApp(appId)) {
      return Response.json({ error: "Not found" }, { status: 404, headers: corsHeaders });
    }
    return Response.json(await getLatestReview(appId, "security-review"), { headers: corsHeaders });
  }

  // ── POST /apps/:id/code/review ─────────────────────────────────────

  const codeReviewMatch = path.match(/\/apps\/([^/]+)\/code\/review$/);
  if (codeReviewMatch && method === "POST") {
    const appId = codeReviewMatch[1];
    if (!await checkApp(appId)) {
      return Response.json({ error: "Not found" }, { status: 404, headers: corsHeaders });
    }
    const t = await reviewTargetFor(appId, { sharedChange: true });
    if ("response" in t) return t.response;
    // Codex-style: review a CHANGE. Only when no change could be named (a
    // lone root commit, git failing) does it fall back to the codebase.
    const prefix = t.change
      ? "Review the change described under \"The change under review\" below. Report only issues that change introduced. Use your tools to read the changed files and the code they affect."
      : "No specific change could be determined, so review this codebase. Use your tools to explore files, search for patterns, and check git history for recent changes; prefer issues in recently changed code.";
    const base = await buildCodeReviewMessage(appId, prefix, t.workspacePath, { changeScoped: !!t.change });
    const userMessage = base && `${base}${t.context}`;
    if (!userMessage) {
      return Response.json({ error: "No code files found to review" }, { status: 400, headers: corsHeaders });
    }
    return runAgentReview({
      appId,
      systemPrompt: CODE_REVIEW_SYSTEM_PROMPT,
      userMessage,
      parseFindings: parseCodeReviewFindings,
      parseOverall: parseCodeReviewOverall,
      reviewedChange: t.change,
      reviewRoot: t.workspacePath,
      targetKey: t.targetKey,
      table: "code-review",
      eventPrefix: "code_review",
      allowedTools: CODE_REVIEW_TOOLS,
      taskWorktree: t.taskWorktree,
      targetHeader: t.header,
    });
  }

  // ── GET /apps/:id/code/reviews ─────────────────────────────────────

  const codeReviewsMatch = path.match(/\/apps\/([^/]+)\/code\/reviews$/);
  if (codeReviewsMatch && method === "GET") {
    const appId = codeReviewsMatch[1];
    if (!await checkApp(appId)) {
      return Response.json({ error: "Not found" }, { status: 404, headers: corsHeaders });
    }
    return Response.json(await getLatestReview(appId, "code-review"), { headers: corsHeaders });
  }

  // ── POST /apps/:id/qa/review ───────────────────────────────────────

  const qaReviewMatch = path.match(/\/apps\/([^/]+)\/qa\/review$/);
  if (qaReviewMatch && method === "POST") {
    const appId = qaReviewMatch[1];
    if (!await checkApp(appId)) {
      return Response.json({ error: "Not found" }, { status: 404, headers: corsHeaders });
    }
    const browserless = await refuseBrowserlessReview("qa-test");
    if (browserless) return browserless;
    const result = await buildBrowserReviewMessage(appId, "Perform functional QA testing on the running web application. Use Playwright browser tools to navigate, click, fill forms, and verify behavior.");
    if (result.error) {
      return Response.json({ error: result.error }, { status: 400, headers: corsHeaders });
    }
    return runAgentReview({
      appId,
      systemPrompt: QA_REVIEW_SYSTEM_PROMPT,
      userMessage: result.message,
      parseFindings: parseQaFindings,
      table: "qa-test",
      eventPrefix: "qa_review",
      allowedTools: QA_REVIEW_TOOLS,
    });
  }

  // ── GET /apps/:id/qa/reviews ───────────────────────────────────────

  const qaReviewsMatch = path.match(/\/apps\/([^/]+)\/qa\/reviews$/);
  if (qaReviewsMatch && method === "GET") {
    const appId = qaReviewsMatch[1];
    if (!await checkApp(appId)) {
      return Response.json({ error: "Not found" }, { status: 404, headers: corsHeaders });
    }
    return Response.json(await getLatestReview(appId, "qa-test"), { headers: corsHeaders });
  }

  // ── POST /apps/:id/design/review ───────────────────────────────────

  const designReviewMatch = path.match(/\/apps\/([^/]+)\/design\/review$/);
  if (designReviewMatch && method === "POST") {
    const appId = designReviewMatch[1];
    if (!await checkApp(appId)) {
      return Response.json({ error: "Not found" }, { status: 404, headers: corsHeaders });
    }
    const browserless = await refuseBrowserlessReview("design-review");
    if (browserless) return browserless;
    const result = await buildBrowserReviewMessage(appId, "Perform a visual design review of the running web application. Use Playwright browser tools to navigate and take screenshots for analysis.");
    if (result.error) {
      return Response.json({ error: result.error }, { status: 400, headers: corsHeaders });
    }
    return runAgentReview({
      appId,
      systemPrompt: DESIGN_REVIEW_SYSTEM_PROMPT,
      userMessage: result.message,
      parseFindings: parseDesignFindings,
      table: "design-review",
      eventPrefix: "design_review",
      allowedTools: DESIGN_REVIEW_TOOLS,
    });
  }

  // ── GET /apps/:id/design/reviews ───────────────────────────────────

  const designReviewsMatch = path.match(/\/apps\/([^/]+)\/design\/reviews$/);
  if (designReviewsMatch && method === "GET") {
    const appId = designReviewsMatch[1];
    if (!await checkApp(appId)) {
      return Response.json({ error: "Not found" }, { status: 404, headers: corsHeaders });
    }
    return Response.json(await getLatestReview(appId, "design-review"), { headers: corsHeaders });
  }

  // ── POST /apps/:id/docs/review ─────────────────────────────────────
  // "review" in the path for uniformity with the other four kinds (claw's
  // runReview builds /apps/:id/<kind>/review), but this agent WRITES docs;
  // its findings are the pages it added/updated.

  const docsReviewMatch = path.match(/\/apps\/([^/]+)\/docs\/review$/);
  if (docsReviewMatch && method === "POST") {
    const appId = docsReviewMatch[1];
    if (!await checkApp(appId)) {
      return Response.json({ error: "Not found" }, { status: 404, headers: corsHeaders });
    }
    const userMessage = await buildCodeReviewMessage(
      appId,
      "Document the recently implemented feature in this project's documentation website (d2e apps: docs/website). Read the plan and git diff to understand what was built, then add or update the documentation pages.",
    );
    if (!userMessage) {
      return Response.json({ error: "No code files found to document" }, { status: 400, headers: corsHeaders });
    }
    return runAgentReview({
      appId,
      systemPrompt: DOCS_UPDATE_SYSTEM_PROMPT,
      userMessage,
      parseFindings: parseDocsUpdateFindings,
      table: "docs-update",
      eventPrefix: "docs_review",
      allowedTools: DOCS_UPDATE_TOOLS,
    });
  }

  // ── GET /apps/:id/docs/reviews ─────────────────────────────────────

  const docsReviewsMatch = path.match(/\/apps\/([^/]+)\/docs\/reviews$/);
  if (docsReviewsMatch && method === "GET") {
    const appId = docsReviewsMatch[1];
    if (!await checkApp(appId)) {
      return Response.json({ error: "Not found" }, { status: 404, headers: corsHeaders });
    }
    return Response.json(await getLatestReview(appId, "docs-update"), { headers: corsHeaders });
  }

  return null;
}

// ── Shared Helpers ────────────────────────────────────────────────

const MAX_CONTEXT_SIZE = 200_000;

// The agreed plan the coder worked from. `docs/plans/<feature>.md` is where the
// facilitated flow writes it; take the most recently modified when a workspace has
// several, since that is the one the current task used.
async function findPlanDoc(wsPath: string): Promise<{ path: string; content: string } | null> {
  const dir = `${wsPath}/docs/plans`;
  let newest: { path: string; content: string; mtime: number } | null = null;
  try {
    for await (const entry of Deno.readDir(dir)) {
      if (!entry.isFile || !entry.name.endsWith(".md")) continue;
      const full = `${dir}/${entry.name}`;
      const stat = await Deno.stat(full);
      const mtime = stat.mtime?.getTime() ?? 0;
      if (!newest || mtime > newest.mtime) {
        newest = { path: `docs/plans/${entry.name}`, content: await Deno.readTextFile(full), mtime };
      }
    }
  } catch {
    return null; // no docs/plans dir — not every workspace is plan-driven
  }
  return newest ? { path: newest.path, content: newest.content } : null;
}

async function collectCodeFiles(wsPath: string): Promise<{ path: string; content: string }[]> {
  const files: { path: string; content: string }[] = [];
  let totalSize = 0;

  async function walk(dir: string, depth = 0) {
    if (depth > 5 || totalSize > MAX_CONTEXT_SIZE) return;
    try {
      for await (const entry of Deno.readDir(dir)) {
        if (totalSize > MAX_CONTEXT_SIZE) return;
        if (entry.name.startsWith(".")) continue;
        if (entry.isDirectory && EXCLUDED_DIRS.has(entry.name)) continue;

        const fullPath = `${dir}/${entry.name}`;
        if (entry.isDirectory) {
          await walk(fullPath, depth + 1);
        } else if (entry.isFile && CODE_EXTENSIONS.test(entry.name)) {
          try {
            const content = await Deno.readTextFile(fullPath);
            if (content.length > 50_000) continue;
            const relPath = fullPath.replace(wsPath + "/", "");
            files.push({ path: relPath, content });
            totalSize += content.length;
          } catch { /* skip unreadable */ }
        }
      }
    } catch { /* skip unreadable dirs */ }
  }

  await walk(wsPath);
  return files;
}
