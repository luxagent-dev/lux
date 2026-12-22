// The report is the whole answer or its one JSON block. Agents often explain
// the block in prose or show command output in blocks of their own; that text
// is not part of the report. Two JSON blocks are ambiguous. A fence marker must
// start a line, which JSON content cannot do.
export function agentReportJSON(answer: string) {
  const trimmed = answer.trim();
  const fences = [...trimmed.matchAll(/^```(.*)$/gm)];
  if (!fences.length) return trimmed;
  const labels = fences.map((fence) => fence[1]!.trim());
  const open = labels.indexOf("json");
  // An unlabeled block is the report only when it is the only block.
  const start = open < 0 && fences.length === 2 && !labels[0] ? 0 : open;
  const close = fences[start + 1];
  if (
    start < 0 ||
    labels.lastIndexOf("json") !== open ||
    !close ||
    labels[start + 1]
  )
    throw new SyntaxError("The report must contain one JSON block.");
  return trimmed.slice(
    fences[start]!.index + fences[start]![0].length,
    close.index,
  );
}
