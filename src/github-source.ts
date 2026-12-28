import { ensure, UserError } from "./domain.ts";
import { repositoryUrl } from "./repository-address.ts";

// Reads repositories the way Git does. A public one needs no token, and GitHub's
// API allows only a few requests an hour without one. A private one is read with
// a token for that repository; see private-repositories.ts.

const TIMEOUT_MS = 10000;
const MAX_FILE_BYTES = 2_000_000;
const MAX_BRANCHES = 500;
const BRANCHES = "refs/heads/";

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
      lines.push(body.toString("utf8", at + 4, at + size).trimEnd());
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

// The commit, name and attributes of each ref that starts with a prefix.
async function listRefs(
  repository: string,
  prefixes: string[],
  token?: string,
) {
  const response = await fetch(
    `${repositoryUrl(repository)}.git/git-upload-pack`,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-git-upload-pack-request",
        accept: "application/x-git-upload-pack-result",
        "git-protocol": "version=2",
        ...(token
          ? {
              authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
            }
          : {}),
      },
      body: `${packet("command=ls-refs\n")}0001${packet("symrefs\n")}${prefixes.map((prefix) => packet(`ref-prefix ${prefix}\n`)).join("")}0000`,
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
    token
      ? `Lux can't read ${repository}.`
      : `Lux can't read ${repository}. Check its name. If it is private, it must be added from your connected GitHub account.`,
  );
  const body = await boundedBody(response);
  if (!body) throw new Error("GitHub sent an unexpectedly long answer.");
  return packets(body).flatMap((line) => {
    const [commit = "", name = "", ...attributes] = line.split(" ");
    if (!/^[a-f0-9]{40}$/.test(commit)) return [];
    const target = attributes
      .find((item) => item.startsWith(`symref-target:${BRANCHES}`))
      ?.slice(`symref-target:${BRANCHES}`.length);
    return [{ commit, name, target }];
  });
}

/** The branch to read, or the default one, and its newest commit. */
export async function newestCommit(
  repository: string,
  branch?: string | null,
  token?: string,
): Promise<{ branch: string; commit: string }> {
  const wanted = branch ? `${BRANCHES}${branch}` : "HEAD";
  const ref = (await listRefs(repository, [wanted], token)).find(
    (item) => item.name === wanted,
  );
  if (ref)
    return { branch: branch || ref.target || "HEAD", commit: ref.commit };
  ensure(
    false,
    branch
      ? `${repository} has no branch named ${branch}.`
      : `${repository} has no commits.`,
    409,
  );
}

/** The branches of a repository. `more` says that the list is cut off. */
export async function repositoryBranches(repository: string, token?: string) {
  const refs = await listRefs(repository, ["HEAD", BRANCHES], token).catch(
    (error) => {
      if (error instanceof UserError) throw error;
      // The API hides the text of an error with status 500 or higher.
      throw new UserError("GitHub did not answer. Try again.", 409);
    },
  );
  ensure(refs.length, `${repository} has no commits.`, 409);
  const branches = refs
    .filter((item) => item.name.startsWith(BRANCHES))
    .map((item) => item.name.slice(BRANCHES.length));
  return {
    repository,
    defaultBranch: refs.find((item) => item.name === "HEAD")?.target ?? null,
    branches: branches.slice(0, MAX_BRANCHES),
    more: branches.length > MAX_BRANCHES,
  };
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
