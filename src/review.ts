import { computeWordDiff } from "./history.js";
import { inlineBlocks } from "./inline.js";

export interface ReviewChange {
  id: string;
  start: number;
  end: number;
  oldText: string;
  newText: string;
  status: "pending" | "accepted" | "rejected";
}
export function proposalChanges(
  before: string,
  after: string,
  edits?: Array<{ oldText: string; newText: string }>,
): ReviewChange[] {
  if (edits)
    return edits
      .filter((e) => e.oldText !== e.newText)
      .map((e, i) => ({
        id: `change-${i}`,
        start: before.indexOf(e.oldText),
        end: before.indexOf(e.oldText) + e.oldText.length,
        ...e,
        status: "pending" as const,
      }))
      .sort((a, b) => a.start - b.start);
  const changes: ReviewChange[] = [];
  let offset = 0,
    current: ReviewChange | undefined;
  for (const op of computeWordDiff(before, after).ops) {
    if (op.op === "equal") {
      offset += op.text.length;
      current = undefined;
      continue;
    }
    if (!current) {
      current = {
        id: `change-${changes.length}`,
        start: offset,
        end: offset,
        oldText: "",
        newText: "",
        status: "pending",
      };
      changes.push(current);
    }
    if (op.op === "delete") {
      current.oldText += op.text;
      offset += op.text.length;
      current.end = offset;
    } else current.newText += op.text;
  }
  return changes;
}
export function reviewedSource(before: string, changes: ReviewChange[]) {
  let result = before;
  for (const change of [...changes].reverse())
    if (change.status === "accepted")
      result =
        result.slice(0, change.start) +
        change.newText +
        result.slice(change.end);
  return result;
}
export function reviewLocations(
  before: string,
  changes: ReviewChange[],
  format: string,
  editablePdf = false,
) {
  const currentSource =
    format === "pdf" && !editablePdf ? before : reviewedSource(before, changes);
  const blocks = ["html", "markdown"].includes(format)
    ? inlineBlocks(currentSource, format)
    : [];
  let shift = 0;
  return changes.map((change) => {
    const start = change.start + (format === "pdf" && !editablePdf ? 0 : shift),
      end =
        start +
        (change.status === "accepted"
          ? change.newText.length
          : change.oldText.length);
    const block =
      blocks.find((b) => b.start <= start && b.end >= end) ||
      blocks.find((b) => b.end >= start);
    if (change.status === "accepted")
      shift += change.newText.length - change.oldText.length;
    return {
      ...change,
      currentStart: start,
      currentEnd: format === "pdf" ? start + change.oldText.length : end,
      page:
        format === "pdf"
          ? Number(
              [
                ...before
                  .slice(0, change.start + 1)
                  .matchAll(/\[Page (\d+)\]/g),
              ].at(-1)?.[1] || 1,
            )
          : undefined,
      line: currentSource.slice(0, start).split("\n").length,
      blockId: block?.id,
      ops: computeWordDiff(change.oldText, change.newText).ops,
    };
  });
}
