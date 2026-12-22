export function normalizeStoryParagraph(value: string): string {
  return value.replace(/\s*\r?\n+\s*/g, " ").replace(/[ \t]+/g, " ").trim();
}

export function splitTextIntoChunks(
  text: string,
  maxLength = 9000,
  overlap = 600,
): string[] {
  if (!text) return [];
  if (!Number.isInteger(maxLength) || maxLength < 1) {
    throw new RangeError("maxLength must be a positive integer");
  }
  if (!Number.isInteger(overlap) || overlap < 0 || overlap >= maxLength) {
    throw new RangeError("overlap must be a non-negative integer smaller than maxLength");
  }
  if (text.length <= maxLength) return [text];

  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + maxLength, text.length);
    if (end < text.length) {
      const lineBreak = text.lastIndexOf("\n", end);
      if (lineBreak > start + Math.floor(maxLength * 0.6)) {
        end = lineBreak + 1;
      }
    }

    chunks.push(text.slice(start, end));
    if (end === text.length) break;
    start = Math.max(start + 1, end - overlap);
  }

  return chunks;
}
