import { languageOf, mask } from "./source.ts";

/** One run of changed lines. `from` and `to` are line numbers in the new text, counted from 0, end not included. */
export interface Piece {
  from: number;
  to: number;
  old: string[];
}

const MAX_CELLS = 4_000_000;

/** The places where two texts differ, as few lines as possible. A very large change comes back as one piece. */
export function pieces(before: string[], after: string[]): Piece[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let a = before.length;
  let b = after.length;
  while (a > start && b > start && before[a - 1] === after[b - 1]) a--, b--;
  const rows = a - start;
  const cols = b - start;
  if (rows === 0 && cols === 0) return [];
  if (rows * cols > MAX_CELLS) return [{ from: start, to: b, old: before.slice(start, a) }];

  // Longest common subsequence, from the end, so that the walk below goes forward.
  const width = cols + 1;
  const common = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      common[i * width + j] = before[start + i] === after[start + j] ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }
  const found: Piece[] = [];
  let open: Piece | undefined;
  for (let i = 0, j = 0; i < rows || j < cols; ) {
    if (i < rows && j < cols && before[start + i] === after[start + j]) {
      open = undefined;
      i++, j++;
      continue;
    }
    if (!open) found.push((open = { from: start + j, to: start + j, old: [] }));
    if (j >= cols || (i < rows && common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) open.old.push(before[start + i++]!);
    else open.to = start + ++j;
  }
  return found;
}

/** The new text with one piece put back to how it was. */
export const without = (after: string[], piece: Piece) => [...after.slice(0, piece.from), ...piece.old, ...after.slice(piece.to)].join("\n");

/** Pieces of a change that alter code, not only comments, blank lines or spacing. */
export function codePieces(path: string, before: string, after: string): { lines: string[]; pieces: Piece[] } {
  const language = languageOf(path);
  const lines = after.split("\n");
  const code = mask(after, language).code.split("\n");
  const squeeze = (part: string[]) => part.join("").replace(/\s+/g, "");
  return {
    lines,
    pieces: pieces(before.split("\n"), lines).filter((piece) => squeeze(code.slice(piece.from, piece.to)) !== squeeze(mask(piece.old.join("\n"), language).code.split("\n"))),
  };
}
