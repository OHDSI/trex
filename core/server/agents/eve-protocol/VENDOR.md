# Vendored eve modules

The modules under this directory are taken over from **eve@1.10.0**
(`dist/src/`, Apache-2.0 — see `LICENSE` and `NOTICE`; the bundled zod build
keeps its own `compiled/zod/LICENSE`). They give trex eve's own translation of
v26 session events into stream version 27, used by
`service/stream-v27.ts`.

Entry points: `execution/v26-history.js` (`createV26HistoryReader`), and
`public/events/stream-checker.js` (`createStreamChecker`), which only
`service/stream-v27.test.ts` uses to validate the output. Every other file is
something they import, transitively.

## Edits

Only import specifiers changed: eve's package-internal `#…` imports were
rewritten to relative paths so Deno can load the files outside eve's package.
The code itself is unchanged.

## Updating

Copy the same files from a newer eve's `dist/src/`, rewrite the `#…` imports
again, and run `service/stream-v27.test.ts`, which checks the output with
eve's own stream checker.
