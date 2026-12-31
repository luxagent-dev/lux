export { Counts, DiffLine, type Row } from "../../web/diff-line.tsx";

/** One line of a diff: removed is red, added is green, and the sign says it too. */
export const DIFF_LOOK = {
  "-": "bg-danger/[0.1] text-[#e3b6b8]",
  "+": "bg-success/[0.12] text-[#c9e6cf]",
  " ": "text-[#8f8f8d]",
};
