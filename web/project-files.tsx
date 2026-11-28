import { useEffect, useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import type { FileMetadata } from "../src/project-files.ts";
import type { RequestFn } from "./model.ts";

export async function downloadFile(request: RequestFn, id: string) {
  const file = await request<FileMetadata & { contentBase64: string }>(
    `/api/files/${id}`,
  );
  const bytes = Uint8Array.from(atob(file.contentBase64), (c) =>
    c.charCodeAt(0),
  );
  const url = URL.createObjectURL(
    new Blob([bytes], { type: "application/octet-stream" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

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
  const [pending, setPending] = useState<{
    fileId: string;
    name: string;
    contentBase64: string;
  }>();
  const picker = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  useEffect(() => {
    const current = ++generation.current;
    setFiles(undefined);
    setError("");
    setPending(undefined);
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
  const upload = async (data: NonNullable<typeof pending>) => {
    const current = generation.current;
    setBusy(true);
    setError("");
    setPending(data);
    try {
      const file = await request<FileMetadata>(
        `/api/projects/${projectId}/files`,
        "PUT",
        data,
      );
      if (generation.current !== current) return;
      setFiles((files) => [
        ...(files || []).filter((item) => item.id !== file.id),
        file,
      ]);
      if (selected.length < 4 && !selected.includes(file.id))
        change([...selected, file.id]);
      setPending(undefined);
      if (picker.current) picker.current.value = "";
    } catch (error) {
      if (generation.current === current)
        setError(error instanceof Error ? error.message : "Upload failed.");
    } finally {
      if (generation.current === current) setBusy(false);
    }
  };
  return (
    <fieldset className="setup-section">
      <legend>Files (up to 4 per run)</legend>
      <label htmlFor="agent-file-upload">Upload file (1 MiB maximum)</label>
      <input
        id="agent-file-upload"
        ref={picker}
        type="file"
        disabled={busy || !files}
        onChange={async (event) => {
          const file = event.currentTarget.files?.[0];
          if (!file) return;
          if (file.size > 1048576) {
            setError("Choose a file of at most 1 MiB.");
            event.currentTarget.value = "";
            return;
          }
          const current = generation.current;
          setBusy(true);
          let bytes: Uint8Array;
          try {
            bytes = new Uint8Array(await file.arrayBuffer());
          } catch {
            if (generation.current === current) {
              setBusy(false);
              setError("Could not read file.");
            }
            return;
          }
          if (generation.current !== current) return;
          let binary = "";
          for (const byte of bytes) binary += String.fromCharCode(byte);
          await upload({
            fileId: crypto.randomUUID(),
            name: file.name,
            contentBase64: btoa(binary),
          });
        }}
      />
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
          {pending ? (
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => void upload(pending)}
            >
              Retry upload
            </Button>
          ) : !files ? (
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
