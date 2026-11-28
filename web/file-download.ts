import type { FileMetadata } from "../src/project-files.ts";
import type { RequestFn } from "./model.ts";

export async function downloadPrivateFile(request: RequestFn, path: string) {
  const file = await request<FileMetadata & { contentBase64: string }>(path);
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

export const downloadFile = (request: RequestFn, id: string) =>
  downloadPrivateFile(request, `/api/files/${id}`);
