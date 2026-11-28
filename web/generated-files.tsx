import { useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import type { Evidence } from "../src/domain.ts";
import type { RequestFn } from "./model.ts";
import { downloadPrivateFile } from "./file-download.ts";

export function GeneratedFiles({
  evidence,
  request,
}: {
  evidence: Evidence[];
  request: RequestFn;
}) {
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const files = evidence.filter(
    (item) => item.kind === "generated_file" && item.observation.file,
  );
  if (!files.length) return null;
  return (
    <section
      className="setup-section generated-files"
      aria-label="Generated files"
    >
      <h3>Files</h3>
      {files.map((file) => (
        <Button
          key={file.id}
          type="button"
          variant="secondary"
          disabled={!!pending}
          onClick={async () => {
            setPending(file.id);
            setError("");
            try {
              await downloadPrivateFile(
                request,
                `/api/evidence/${file.id}/file`,
              );
            } catch {
              setError("Could not download the file. Try again.");
            } finally {
              setPending("");
            }
          }}
        >
          {pending === file.id ? "Downloading" : "Download"}{" "}
          {file.observation.file!.name}
        </Button>
      ))}
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
