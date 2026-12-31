import { branchName, ensure, UserError } from "./domain.ts";
import { githubLimit } from "./github-limit.ts";
import { repositoryUrl } from "./repository-address.ts";

// Reads repositories the way Git does. A public one needs no token, and GitHub's
// API allows only a few requests an hour without one. A private one is read with
// a token for that repository; see private-repositories.ts.

const TIMEOUT_MS = 10000;
const MAX_FILE_BYTES = 2_000_000;
const MAX_BRANCHES = 500;
// A link's branch is looked up by at most this many of its first folders.
const MAX_LINK_PARTS = 10;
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
    // The last line of a list that was cut off.
    else if (at + size > body.length) break;
    else {
      lines.push(body.toString("utf8", at + 4, at + size).replace(/\n$/, ""));
      at += size;
    }
  }
  return lines;
}

// GitHub asks Lux to wait. Like an outage, it passes.
class GithubLimitError extends Error {}

// An outage passes, so the caller can try again. A refusal needs a person.
function requireAnswer(response: Response, refusal: string) {
  const limit = githubLimit(response);
  if (limit) throw new GithubLimitError(limit);
  if (response.status >= 500)
    throw new Error(`GitHub answered with HTTP ${response.status}.`);
  ensure(response.ok, refusal, 409);
}

/** The start of an answer. `cut` says that there was more. */
async function boundedBody(response: Response) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > MAX_FILE_BYTES) break;
  }
  return {
    body: Buffer.concat(chunks).subarray(0, MAX_FILE_BYTES),
    cut: size > MAX_FILE_BYTES,
  };
}

// The commit, name and attributes of each ref that starts with a prefix. GitHub
// sends HEAD first and then sorts by name, so a cut list still holds the default
// branch, and a branch comes before the longer names that it starts.
async function listRefs(
  repository: string,
  prefixes: string[],
  token?: string,
  signal = AbortSignal.timeout(TIMEOUT_MS),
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
      signal,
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
  const { body, cut } = await boundedBody(response);
  const refs = packets(body).flatMap((line) => {
    const [commit = "", name = "", ...attributes] = line.split(" ");
    if (!/^[a-f0-9]{40}$/.test(commit)) return [];
    const target = attributes
      .find((item) => item.startsWith(`symref-target:${BRANCHES}`))
      ?.slice(`symref-target:${BRANCHES}`.length);
    return [{ commit, name, target }];
  });
  return { refs, cut };
}

/** The branch to read, or the default one, and its newest commit. */
export async function newestCommit(
  repository: string,
  branch?: string | null,
  token?: string,
  signal?: AbortSignal,
): Promise<{ branch: string; commit: string }> {
  const wanted = branch ? `${BRANCHES}${branch}` : "HEAD";
  const { refs } = await listRefs(repository, [wanted], token, signal);
  const ref = refs.find((item) => item.name === wanted);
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

const missing = (error: unknown) => {
  if (error instanceof UserError) return undefined;
  throw error;
};

// The branch in a path such as feature/tax/src, which may go on into a folder.
// Git allows only one: feature and feature/tax can't both be branches.
async function linkedBranch(
  repository: string,
  path: string,
  listed: string[],
  cut: boolean,
  token?: string,
) {
  const parts = path.split("/").filter(Boolean);
  const names = parts
    .slice(0, MAX_LINK_PARTS)
    .map((_, index) => parts.slice(0, index + 1).join("/"))
    .filter((name) => branchName.safeParse(name).success);
  const known = names.find((name) => listed.includes(name));
  if (known || !cut) return known;
  const found = await Promise.all(
    names.map((name) =>
      newestCommit(repository, name, token).then(() => name, missing),
    ),
  );
  return found.find(Boolean);
}

/** The branches of a repository. `more` says that the list is cut off.
 * For the path of a link, `linked` is the branch it opens, or null for none. */
export async function repositoryBranches(
  repository: string,
  link?: string,
  token?: string,
) {
  try {
    const { refs, cut } = await listRefs(repository, ["HEAD", BRANCHES], token);
    ensure(refs.length, `${repository} has no commits.`, 409);
    const branches = refs
      .filter((item) => item.name.startsWith(BRANCHES))
      .map((item) => item.name.slice(BRANCHES.length));
    return {
      repository,
      defaultBranch: refs.find((item) => item.name === "HEAD")?.target ?? null,
      branches: branches.slice(0, MAX_BRANCHES),
      more: cut || branches.length > MAX_BRANCHES,
      ...(link
        ? {
            linked:
              (await linkedBranch(repository, link, branches, cut, token)) ??
              null,
          }
        : {}),
    };
  } catch (error) {
    if (error instanceof UserError) throw error;
    // The API hides the text of an error with status 500 or higher.
    throw new UserError(
      error instanceof GithubLimitError
        ? error.message
        : "GitHub did not answer. Try again.",
      409,
    );
  }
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
  const { body, cut } = await boundedBody(response);
  return cut ? undefined : body.toString("utf8");
}
