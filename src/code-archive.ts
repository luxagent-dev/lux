import { gunzip, gzip } from "node:zlib";
import { promisify } from "node:util";
import { ensure } from "./domain.ts";

// The files of one commit of a private repository. They live in memory while a
// run starts or its report is checked, and are never saved.
export type CodeArchive = {
  /** What the sandbox gets: a .tar.gz with one folder that holds the files. */
  packed: Buffer;
  read: (path: string) => string | undefined;
  /** Every text in the repository, to find copied passages. */
  texts: () => Iterable<string>;
};

const DOWNLOAD_LIMIT = 100_000_000;
// A provider accepts at most 10 MiB of files with a request, 5 MiB for each.
const PACKED_LIMIT = 10_000_000;
export const ARCHIVE_PART = 5_000_000;
const UNPACKED_LIMIT = 50_000_000;
const LARGEST_TEXT = 2_000_000;
const BLOCK = 512;
// The same files that a public repository's clone leaves out.
const MEDIA =
  /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|psd|mp[34]|mov|avi|webm|wav|ogg|flac|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar)$/i;

const tooLarge = (what: string) =>
  `This repository is too large for Lux to read. ${what}`;

async function boundedDownload(response: Response) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    ensure(
      size <= DOWNLOAD_LIMIT,
      tooLarge("Its compressed size is over 100 MB."),
      409,
    );
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// GitHub's archives have ordinary headers and, for long names, a header before
// the file with the full name.
function* entries(tar: Buffer) {
  let longName: string | undefined;
  let start: number | undefined;
  for (let at = 0; at + BLOCK <= tar.length;) {
    const header = tar.subarray(at, at + BLOCK);
    if (!header[0]) return;
    const field = (from: number, length: number) =>
      header
        .toString("utf8", from, from + length)
        .replace(/\0.*$/s, "")
        .trim();
    const size = Number.parseInt(field(124, 12) || "0", 8);
    const end = at + BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    ensure(
      Number.isSafeInteger(size) && size >= 0 && end <= tar.length,
      "GitHub sent an incomplete copy of the code.",
      409,
    );
    const data = tar.subarray(at + BLOCK, at + BLOCK + size);
    const type = String.fromCharCode(header[156] || 48);
    if (type === "x" || type === "L") {
      start ??= at;
      longName =
        type === "L"
          ? data.toString("utf8").replace(/\0.*$/s, "")
          : (paxPath(data) ?? longName);
    } else if (type !== "g") {
      const prefix = field(345, 155);
      yield {
        name:
          longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100)),
        type,
        data,
        raw: tar.subarray(start ?? at, end),
      };
      longName = undefined;
      start = undefined;
    }
    at = end;
  }
}

// Records look like "28 path=folder/name\n", with their own length in bytes.
function paxPath(data: Buffer) {
  let found: string | undefined;
  for (let at = 0; at < data.length;) {
    const space = data.indexOf(32, at);
    const size = Number(data.toString("latin1", at, space));
    if (space < 0 || !Number.isInteger(size) || size <= 0) return found;
    const record = data.toString("utf8", space + 1, at + size - 1);
    if (record.startsWith("path=")) found = record.slice(5);
    at += size;
  }
  return found;
}

/** Keeps the readable files of a GitHub archive. Links, and files whose name
 * leads outside the folder, never reach the sandbox. */
export async function codeArchive(download: Buffer): Promise<CodeArchive> {
  const tar = await promisify(gunzip)(download, {
    maxOutputLength: DOWNLOAD_LIMIT * 5,
  }).catch((cause: unknown) => {
    ensure(
      (cause as { code?: string }).code !== "ERR_BUFFER_TOO_LARGE",
      tooLarge("It is over 500 MB with its pictures and other media."),
      409,
    );
    throw new Error("GitHub sent an unreadable copy of the code.", { cause });
  });
  const files = new Map<string, Buffer>();
  const kept: Buffer[] = [];
  let size = 0;
  for (const { name, type, data, raw } of entries(tar)) {
    const [folder, ...parts] = name.split("/");
    const path = parts.join("/");
    if (
      type !== "0" ||
      !folder ||
      folder === ".." ||
      parts.some((part) => !part || part === "." || part === "..") ||
      !path ||
      MEDIA.test(path)
    )
      continue;
    size += data.length;
    ensure(
      size <= UNPACKED_LIMIT,
      tooLarge("Its code is over 50 MB without pictures and other media."),
      409,
    );
    files.set(path, data);
    kept.push(raw);
  }
  ensure(files.size, "This repository has no code to read.", 409);
  const packed = await promisify(gzip)(
    Buffer.concat([...kept, Buffer.alloc(BLOCK * 2)]),
  );
  ensure(
    packed.length <= PACKED_LIMIT,
    tooLarge("Its compressed code is over 10 MB."),
    409,
  );
  const text = (data: Buffer) =>
    data.length > LARGEST_TEXT || data.includes(0)
      ? undefined
      : data.toString("utf8");
  return {
    packed,
    read: (path) => {
      const data = files.get(path);
      return data && text(data);
    },
    *texts() {
      for (const data of files.values()) {
        const value = text(data);
        if (value) yield value;
      }
    },
  };
}

export async function downloadArchive(
  repository: string,
  commit: string,
  token: string,
) {
  const response = await fetch(
    `https://api.github.com/repos/${repository}/tarball/${commit}`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(60000),
    },
  );
  if (response.status === 429 || response.status >= 500)
    throw new Error(`GitHub answered with HTTP ${response.status}.`);
  ensure(response.ok, `Lux can't read ${repository}.`, 409);
  return codeArchive(await boundedDownload(response));
}

// A passage is code that somebody would recognize, not a name or a short call.
const PASSAGE = 60;
const STEP = PASSAGE / 2;
// A row of dashes or spaces repeats everywhere. A few places are enough.
const SAME_BLOCKS = 20;
export const REMOVED_CODE = "[code removed]";

// The text without spaces, and where each of its characters came from.
function dense(text: string) {
  const places: number[] = [];
  let value = "";
  for (let at = 0; at < text.length; at++)
    if (!/\s/.test(text[at]!)) {
      value += text[at];
      places.push(at);
    }
  return { value, places };
}

/** Replaces longer passages that were copied from the repository. Spaces and
 * line breaks don't matter. Any copy of 60 characters holds one whole block of
 * 30 that starts at a multiple of 30 in its file, so only those are looked up. */
export function withoutCopiedCode(
  texts: readonly string[],
  archive: Pick<CodeArchive, "texts">,
): string[] {
  const written = texts.map((text) => dense(text));
  const blocks = new Map<string, [number, number][]>();
  for (const [index, { value }] of written.entries())
    if (value.length >= PASSAGE)
      for (let at = 0; at + STEP <= value.length; at++) {
        const block = value.slice(at, at + STEP);
        const places = blocks.get(block);
        if (places) {
          if (places.length < SAME_BLOCKS) places.push([index, at]);
        } else blocks.set(block, [[index, at]]);
      }
  const copied: [number, number][][] = texts.map(() => []);
  if (blocks.size)
    for (const source of archive.texts()) {
      const file = source.replace(/\s+/g, "");
      for (let at = 0; at + STEP <= file.length; at += STEP)
        for (const [index, found] of blocks.get(file.slice(at, at + STEP)) ??
          []) {
          const { value } = written[index]!;
          let before = 0;
          while (
            before < found &&
            before < at &&
            value[found - before - 1] === file[at - before - 1]
          )
            before++;
          let after = STEP;
          while (
            found + after < value.length &&
            at + after < file.length &&
            value[found + after] === file[at + after]
          )
            after++;
          if (before + after >= PASSAGE)
            copied[index]!.push([found - before, found + after]);
        }
    }
  return texts.map((text, index) => {
    const { places } = written[index]!;
    let result = "";
    let kept = 0;
    let end = 0;
    for (const [from, to] of copied[index]!.sort((a, b) => a[0] - b[0])) {
      if (to <= end) continue;
      if (from >= end)
        result += text.slice(kept, places[from]) + REMOVED_CODE;
      end = to;
      kept = places[to - 1]! + 1;
    }
    return result + text.slice(kept);
  });
}
