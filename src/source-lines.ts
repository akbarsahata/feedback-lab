/**
 * Splits submitted source into display lines. CRLF, CR, and LF are all line
 * endings, and the final empty split from a trailing newline is removed. The
 * source text itself is never rewritten, so line content keeps its BOM,
 * whitespace, and original bytes.
 */
export function splitSourceLines(source: string): string[] {
  const lines = source.split(/\r\n|\r|\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}
