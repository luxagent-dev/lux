import { downloadFile } from "./file-download.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import type { FileMetadata } from "../src/project-files.ts";
import { Button } from "./arc/button.tsx";
import { FileDrop, fileSize } from "./file-drop.tsx";
import { DownloadIcon, TrashIcon } from "./icons.tsx";
import type { RequestFn } from "./model.ts";
import { ControlTooltip } from "./ui.tsx";

const MAX_SELECTED = 4;
// The API accepts a file of 1 MiB. src/project-files.ts has the same limits,
// but it needs Node.
const MAX_BYTES = 1048576;

// Lux keeps letters, digits, spaces, dots, dashes and underscores in a name.
export function storedFileName(name: string) {
  const clean = name.replace(/[^A-Za-z0-9._ -]+/g, "").replace(/ {2,}/g, " ");
  const extension = /\.[A-Za-z0-9]{1,10}$/.exec(clean)?.[0] ?? "";
  const stem = clean
    .slice(0, clean.length - extension.length)
    .replace(/^[^A-Za-z0-9]+/, "")
    .trimEnd()
    .slice(0, 120 - extension.length);
  return `${stem || "file"}${extension}`;
}

function readBase64(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve(String(reader.result).replace(/^data:[^,]*,?/, ""));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
    reader.readAsDataURL(file);
  });
}

/**
 * The files saved in a project and the ones an agent uses. It lives in the
 * dialog, so an upload goes on after its panel closes.
 */
export function useProjectFiles({
  projectId,
  enabled,
  selected,
  select,
  request,
}: {
  projectId: string;
  enabled: boolean;
  selected: string[];
  select: (change: (ids: string[]) => string[]) => void;
  request: RequestFn;
}) {
  const [files, setFiles] = useState<FileMetadata[]>();
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  // Work for a project that is no longer chosen must not change this one.
  const generation = useRef(0);
  useEffect(() => {
    const current = ++generation.current;
    setFiles(undefined);
    setErrors([]);
    setBusy(false);
    if (enabled && projectId)
      void request<FileMetadata[]>(`/api/projects/${projectId}/files`)
        .then((value) => {
          if (generation.current === current) setFiles(value);
        })
        .catch(() => {
          if (generation.current === current)
            setErrors(["Could not load files."]);
        });
    return () => {
      generation.current++;
    };
  }, [projectId, enabled, request, reload]);

  const add = async (chosen: File[]) => {
    const current = generation.current;
    const problems: string[] = [];
    let room = MAX_SELECTED - selected.length;
    setBusy(true);
    setErrors([]);
    for (const file of chosen) {
      if (file.size > MAX_BYTES) {
        problems.push(`${file.name} is over 1 MB.`);
        continue;
      }
      if (room < 1) {
        problems.push(
          `${file.name} was not added. The limit is ${MAX_SELECTED} files.`,
        );
        continue;
      }
      try {
        const saved = await request<FileMetadata>(
          `/api/projects/${projectId}/files`,
          "PUT",
          {
            fileId: crypto.randomUUID(),
            name: storedFileName(file.name),
            contentBase64: await readBase64(file),
          },
        );
        if (generation.current !== current) return;
        room--;
        setFiles((files) => [...(files ?? []), saved]);
        select((ids) => [...ids, saved.id]);
      } catch (cause) {
        if (generation.current !== current) return;
        problems.push(
          `${file.name} was not added. ${cause instanceof Error ? cause.message : "Try again."}`,
        );
      }
    }
    setErrors(problems);
    setBusy(false);
  };
  const remove = async (file: FileMetadata) => {
    const current = generation.current;
    setBusy(true);
    setErrors([]);
    try {
      await request(`/api/projects/${projectId}/files`, "DELETE", {
        fileId: file.id,
      });
      if (generation.current !== current) return;
      setFiles((files) => files?.filter((item) => item.id !== file.id));
      select((ids) => ids.filter((id) => id !== file.id));
    } catch (cause) {
      if (generation.current === current)
        setErrors([
          cause instanceof Error ? cause.message : "Could not remove file.",
        ]);
    } finally {
      if (generation.current === current) setBusy(false);
    }
  };
  const download = useCallback(
    (file: FileMetadata) =>
      void downloadFile(request, file.id).catch(() =>
        setErrors(["Download failed."]),
      ),
    [request],
  );
  return {
    files,
    errors,
    busy,
    add,
    remove,
    download,
    retry: () => setReload((value) => value + 1),
  };
}

export function ProjectFiles({
  project: { files, errors, busy, add, remove, download, retry },
  selected,
  change,
}: {
  project: ReturnType<typeof useProjectFiles>;
  selected: string[];
  change: (ids: string[]) => void;
}) {
  const missing = files
    ? selected.filter((id) => !files.some((file) => file.id === id))
    : [];
  return (
    <FileDrop
      label="Files"
      title="Drop files or browse"
      hint={`Up to ${MAX_SELECTED} files, 1 MB each`}
      multiple
      busy={busy}
      full={!files || selected.length >= MAX_SELECTED}
      add={(chosen) => void add(chosen)}
    >
      {files?.length ? (
        <ul className="file-list">
          {files.map((file) => (
            <li key={file.id}>
              <Checkbox
                label={file.name}
                checked={selected.includes(file.id)}
                disabled={
                  busy ||
                  (!selected.includes(file.id) &&
                    selected.length >= MAX_SELECTED)
                }
                onCheckedChange={(checked) =>
                  change(
                    checked
                      ? [...selected, file.id]
                      : selected.filter((id) => id !== file.id),
                  )
                }
              />
              <small>{fileSize(file.size)}</small>
              <ControlTooltip label="Download" portal>
                <Button
                  variant="ghost"
                  size="sm"
                  shape="square"
                  icon={<DownloadIcon />}
                  disabled={busy}
                  aria-label={`Download ${file.name}`}
                  onClick={() => download(file)}
                />
              </ControlTooltip>
              <ControlTooltip label="Remove from the project" portal>
                <Button
                  variant="ghost"
                  size="sm"
                  shape="square"
                  icon={<TrashIcon />}
                  disabled={busy}
                  aria-label={`Remove ${file.name}`}
                  onClick={(event) => {
                    // The row goes away with the button that has the focus.
                    const panel = event.currentTarget.closest(".file-drop");
                    void remove(file).then(() =>
                      requestAnimationFrame(() =>
                        panel
                          ?.querySelector<HTMLElement>(".file-drop-area")
                          ?.focus(),
                      ),
                    );
                  }}
                />
              </ControlTooltip>
            </li>
          ))}
        </ul>
      ) : null}
      {missing.map((id) => (
        <p role="alert" key={id}>
          A selected file was removed.{" "}
          <Button
            size="sm"
            onClick={() => change(selected.filter((value) => value !== id))}
          >
            Remove selection
          </Button>
        </p>
      ))}
      {errors.length ? (
        <div className="file-errors" role="alert">
          {errors.map((error) => (
            <p key={error}>{error}</p>
          ))}
          {files ? null : (
            <Button size="sm" onClick={retry}>
              Retry
            </Button>
          )}
        </div>
      ) : null}
    </FileDrop>
  );
}
