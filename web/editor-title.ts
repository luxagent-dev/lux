import type { EditorState } from "./editor.tsx";

// Kept out of editor.tsx so the dialog can show its title while its code loads.
export const editorTitle = (editor: EditorState) =>
  editor.type === "setup"
    ? "Create agent"
    : editor.type === "project"
      ? editor.id
        ? "Project settings"
        : "Add a running app"
      : editor.type === "credential"
        ? "Save target credential"
        : editor.rerun
          ? "Edit and rerun"
          : editor.copy
            ? "Copy agent"
            : editor.id
              ? "Agent settings"
              : "Create agent";
