"use client";

import { useState } from "react";
import type { Project } from "./content/types.ts";
import { Dialog, Field } from "./console-dialog.tsx";

export function NewProject({
  taken,
  onCreate,
  onClose,
}: {
  taken: string[];
  onCreate: (p: Project) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [repo, setRepo] = useState("");
  const [address, setAddress] = useState("");
  const used = taken.some((t) => t.toLowerCase() === name.trim().toLowerCase());
  const ready =
    Boolean(name.trim()) &&
    !used &&
    /^[\w.-]+\/[\w.-]+$/.test(repo.trim()) &&
    /^(https?:\/\/)?[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(address.trim());
  return (
    <Dialog
      title="New project"
      confirm="Create project"
      ready={ready}
      onConfirm={() => onCreate({ name: name.trim(), repo: repo.trim() })}
      onClose={onClose}
    >
      <Field
        label="Name"
        value={name}
        maxLength={24}
        onChange={(e) => setName(e.target.value)}
        placeholder="Wholesale"
        error={used ? "There is already a project with this name." : undefined}
      />
      <Field
        label="GitHub repository"
        value={repo}
        onChange={(e) => setRepo(e.target.value)}
        placeholder="sundry/wholesale"
      />
      <Field
        label="App address"
        inputMode="url"
        value={address}
        onChange={(e) => setAddress(e.target.value)}
        placeholder="staging.sundry.example"
      />
    </Dialog>
  );
}
