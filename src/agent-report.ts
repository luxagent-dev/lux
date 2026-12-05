// The report is the whole answer or its one JSON block. Agents often explain
// the block in prose; that text is not part of the report. A fence marker must
// start a line, which JSON content cannot do.
export function agentReportJSON(answer: string) {
  const trimmed = answer.trim();
  const fences = [...trimmed.matchAll(/^```(.*)$/gm)];
  if (!fences.length) return trimmed;
  const [open, close] = fences;
  if (
    fences.length !== 2 ||
    !/^(?:json)?\s*$/.test(open![1]!) ||
    close![1]!.trim()
  )
    throw new SyntaxError("The report must contain one JSON block.");
  return trimmed.slice(open!.index! + open![0].length, close!.index);
}
