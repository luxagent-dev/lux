import { ensure } from "./domain.ts";
import { repositoryUrl } from "./repository-address.ts";

// Reads public repositories the way Git does. These addresses need no token,
// and GitHub's API allows only a few requests an hour without one.

const TIMEOUT_MS = 10000;
const MAX_FILE_BYTES = 2_000_000;

// One line of Git's wire format: its length in hex, then the text.
const packet = (text: string) =>
  (Buffer.byteLength(text) + 4).toString(16).padStart(4, "0") + text;

function packets(body: Buffer) {
  const lines: string[] = [];
  for (let at = 0; at + 4 <= body.length;) {
    const size = Number.parseInt(body.toString("latin1", at, at + 4), 16);
    // Sizes below 4 are separators without text.
    if (!(size > 4)) at += 4;
    else {
      lines.push(body.toString("utf8", at + 4, at + size).replace(/\n$/, ""));
      at += size;
    }
  }
  return lines;
}

// An outage passes, so the caller can try again. A refusal needs a person.
function requireAnswer(response: Response, refusal: string) {
  if (response.status === 429 || response.status >= 500)
    throw new Error(`GitHub answered with HTTP ${response.status}.`);
  ensure(response.ok, refusal, 409);
}

async function boundedBody(response: Response) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MAX_FILE_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The branch to read, or the default one, and its newest commit. */
export async function newestCommit(
  repository: string,
  branch?: string | null,
): Promise<{ branch: string; commit: string }> {
  const wanted = branch ? `refs/heads/${branch}` : "HEAD";
  const response = await fetch(
    `${repositoryUrl(repository)}.git/git-upload-pack`,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-git-upload-pack-request",
        accept: "application/x-git-upload-pack-result",
        "git-protocol": "version=2",
      },
      body: `${packet("command=ls-refs\n")}0001${packet("symrefs\n")}${packet(`ref-prefix ${wanted}\n`)}0000`,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  ensure(
    response.status < 300 || response.status >= 400,
    `${repository} has moved. Use its new GitHub address.`,
    409,
  );
  requireAnswer(
    response,
    `Lux can't read ${repository}. Check its name and that it is public.`,
  );
  const body = await boundedBody(response);
  if (!body) throw new Error("GitHub sent an unexpectedly long answer.");
  for (const line of packets(body)) {
    const [commit, name, ...attributes] = line.split(" ");
    if (name !== wanted || !/^[a-f0-9]{40}$/.test(commit!)) continue;
    const target = attributes
      .find((item) => item.startsWith("symref-target:refs/heads/"))
      ?.slice("symref-target:refs/heads/".length);
    return { branch: branch || target || "HEAD", commit: commit! };
  }
  ensure(
    false,
    branch
      ? `${repository} has no branch named ${branch}.`
      : `${repository} has no commits.`,
    409,
  );
}

/** A file at one commit, or nothing when it isn't there or is too large. */
export async function readSourceFile(
  repository: string,
  commit: string,
  path: string,
) {
  const response = await fetch(
    `https://raw.githubusercontent.com/${repository}/${commit}/${path.split("/").map(encodeURIComponent).join("/")}`,
    { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) },
  );
  if (response.status === 404) return undefined;
  requireAnswer(response, "Lux can no longer read this repository.");
  return (await boundedBody(response))?.toString("utf8");
}
