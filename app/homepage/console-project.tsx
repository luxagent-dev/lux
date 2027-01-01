"use client";

import { useState } from "react";
import type { Project } from "./content/types.ts";
import { Dialog, Field } from "./console-dialog.tsx";

/** A project is named after its repository. */
export function NewProject({
  taken,
  onCreate,
  onClose,
}: {
  taken: Project[];
  onCreate: (p: Project) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const repo =
    /^(?:https?:\/\/github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
      text.trim(),
    )?.[1];
  const used = taken.some((t) => t.repo.toLowerCase() === repo?.toLowerCase());
  return (
    <Dialog
      title="Add repository"
      confirm="Add repository"
      ready={Boolean(repo) && !used}
      onConfirm={() => onCreate({ name: repo!, repo: repo! })}
      onClose={onClose}
    >
      <Field
        label="GitHub repository"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="https://github.com/sundry/wholesale"
        error={used ? "This repository is already here." : undefined}
      />
    </Dialog>
  );
}
