import { useRef, useState, type ReactNode } from "react";
import { Button } from "./arc/button.tsx";
import { UploadIcon } from "./icons.tsx";

export const fileSize = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, "")} MB`;

/**
 * A place to drop files, or to press and browse for them. Modeled on beUI's
 * File Upload (MIT), in the console's shapes.
 */
export function FileDrop({
  label,
  title,
  hint,
  accept,
  multiple = false,
  busy = false,
  full = false,
  add,
  children,
}: {
  /** What the files are, for screen readers. */
  label: string;
  title: string;
  hint: string;
  accept?: string;
  multiple?: boolean;
  busy?: boolean;
  /** No room for another file, so only the files show. */
  full?: boolean;
  add: (files: File[]) => void;
  children?: ReactNode;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  return (
    // A file dropped beside the button must not replace the page.
    <div
      className="file-drop"
      onDragOver={(event) => {
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null))
          setOver(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setOver(false);
        const files = [...event.dataTransfer.files];
        if (files.length && !busy) add(files);
      }}
    >
      {full ? null : (
        <Button
          variant="ghost"
          className="file-drop-area"
          data-over={over || undefined}
          aria-label={`${busy ? "Adding…" : title} ${hint}, ${label}`}
          // It keeps the focus while it works. A disabled button would lose it.
          aria-disabled={busy || undefined}
          aria-busy={busy || undefined}
          onClick={() => {
            if (!busy) input.current?.click();
          }}
        >
          <UploadIcon size={20} />
          <span>{busy ? "Adding…" : title}</span> <small>{hint}</small>
        </Button>
      )}
      {/* design-system: native input: the button above opens this file picker. */}
      <input
        ref={input}
        type="file"
        hidden
        aria-label={label}
        accept={accept}
        multiple={multiple}
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          // Choosing the same file again must count as a new choice.
          event.target.value = "";
          if (files.length) add(files);
        }}
      />
      {children}
    </div>
  );
}
