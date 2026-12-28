// Head/tail truncation for tool output. `maxChars` bounds RETAINED CONTENT;
// the warning header and omission marker are additional (see the design doc's
// "Truncation format" section — budget.ts accounts for the overhead).
//
// Format (modelled on Codex's output truncation):
//   Warning: truncated output (original length: N chars, total lines: M)
//
//   <head>
//
//   …K chars truncated…
//
//   <tail>
export const TRUNCATION_HEADER_OVERHEAD = 120;

/** Line count as an editor shows it: a final line without a trailing newline still counts. */
function countLines(text: string): number {
  if (text.length === 0) return 0;
  let n = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) n++;
  return text.endsWith("\n") ? n : n + 1;
}

export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars / 2);
  const tail = maxChars - head;
  const omitted = text.length - maxChars;
  return (
    `Warning: truncated output (original length: ${text.length} chars, total lines: ${countLines(text)})\n\n` +
    text.slice(0, head) +
    `\n\n…${omitted} chars truncated…\n\n` +
    text.slice(text.length - tail)
  );
}
