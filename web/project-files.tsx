import { downloadFile } from "./file-download.ts";
import { useEffect, useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import type { FileMetadata } from "../src/project-files.ts";
import type { RequestFn } from "./model.ts";

export function ProjectFiles({
  projectId,
  selected,
  request,
  change,
  busy,
  setBusy,
}: {
  projectId: string;
  selected: string[];
  request: RequestFn;
  change: (ids: string[]) => void;
  busy: boolean;
  setBusy: (value: boolean) => void;
}) {
  const [files, setFiles] = useState<FileMetadata[]>();
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const generation = useRef(0);
  useEffect(() => {
    const current = ++generation.current;
    setFiles(undefined);
    setError("");
    setBusy(false);
    void request<FileMetadata[]>(`/api/projects/${projectId}/files`)
      .then((value) => {
        if (generation.current === current) setFiles(value);
      })
      .catch(() => {
        if (generation.current === current) setError("Could not load files.");
      });
    return () => {
      generation.current++;
      setBusy(false);
    };
  }, [projectId, request, reload, setBusy]);
  if (!error && !selected.length && !files?.length) return null;
  return (
    <fieldset className="setup-section" aria-label="Files">
      {files?.map((file) => (
        <div key={file.id} className="file-selection">
          <Checkbox
            label={file.name}
            checked={selected.includes(file.id)}
            disabled={
              busy || (!selected.includes(file.id) && selected.length >= 4)
            }
            onCheckedChange={(checked) =>
              change(
                checked
                  ? [...selected, file.id]
                  : selected.filter((id) => id !== file.id),
              )
            }
          />
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            aria-label={`Download ${file.name}`}
            onClick={() =>
              void downloadFile(request, file.id).catch(() =>
                setError("Download failed."),
              )
            }
          >
            Download
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            aria-label={`Remove ${file.name}`}
            onClick={async () => {
              const current = generation.current;
              setBusy(true);
              setError("");
              try {
                await request(`/api/projects/${projectId}/files`, "DELETE", {
                  fileId: file.id,
                });
                if (generation.current !== current) return;
                setFiles((files) =>
                  files?.filter((item) => item.id !== file.id),
                );
                change(selected.filter((id) => id !== file.id));
              } catch (error) {
                if (generation.current === current)
                  setError(
                    error instanceof Error
                      ? error.message
                      : "Could not remove file.",
                  );
              } finally {
                if (generation.current === current) setBusy(false);
              }
            }}
          >
            Remove
          </Button>
        </div>
      ))}
      {files &&
        selected
          .filter((id) => !files.some((file) => file.id === id))
          .map((id) => (
            <p role="alert" key={id}>
              A selected file was removed.{" "}
              <Button
                type="button"
                variant="secondary"
                onClick={() => change(selected.filter((value) => value !== id))}
              >
                Remove selection
              </Button>
            </p>
          ))}
      {error ? (
        <div role="alert">
          {error}{" "}
          {!files ? (
            <Button
              type="button"
              variant="secondary"
              onClick={() => setReload((value) => value + 1)}
            >
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}
    </fieldset>
  );
}
