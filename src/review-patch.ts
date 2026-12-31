// GitHub supplies a unified patch. Each hunk resets both numbers, even when
// previous changes shifted the old and new files by different amounts.
export type PatchLine = {
  was?: number;
  now?: number;
  sign: "+" | "-" | " ";
  text: string;
};

export function reviewPatch(file: {
  patch?: string;
  additions: number;
  deletions: number;
}) {
  if (!file.patch) return;
  const rows: (PatchLine | string)[] = [];
  let was = 0,
    now = 0,
    oldLeft = 0,
    newLeft = 0,
    added = 0,
    removed = 0;
  for (const line of file.patch.replace(/\n$/, "").split("\n")) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      if (oldLeft || newLeft) return;
      was = Number(hunk[1]);
      now = Number(hunk[3]);
      oldLeft = Number(hunk[2] ?? 1);
      newLeft = Number(hunk[4] ?? 1);
      rows.push(line);
      continue;
    }
    if (line === "\\ No newline at end of file") {
      rows.push(line);
      continue;
    }
    const sign = line[0];
    if (sign !== "+" && sign !== "-" && sign !== " ") return;
    if (sign !== "+" && --oldLeft < 0) return;
    if (sign !== "-" && --newLeft < 0) return;
    if (sign === "+") added++;
    if (sign === "-") removed++;
    rows.push({
      sign,
      text: line.slice(1),
      was: sign === "+" ? undefined : was++,
      now: sign === "-" ? undefined : now++,
    });
  }
  if (
    !oldLeft &&
    !newLeft &&
    added === file.additions &&
    removed === file.deletions
  )
    return rows;
}
