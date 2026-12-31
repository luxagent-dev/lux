import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** A repository archive like the ones GitHub makes, from git itself. */
export function gitArchive(
  files: Record<string, string | Buffer>,
  links: Record<string, string> = {},
) {
  const folder = mkdtempSync(join(tmpdir(), "lux-archive-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", folder, ...args], {
      maxBuffer: 200_000_000,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
    });
  try {
    git("init", "-q");
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(folder, dirname(path)), { recursive: true });
      writeFileSync(join(folder, path), text);
    }
    for (const [path, target] of Object.entries(links))
      symlinkSync(target, join(folder, path));
    git("add", "-A");
    git("commit", "-qm", "files");
    return git(
      "archive",
      "--format=tar.gz",
      "--prefix=acme-secret-aaaaaaa/",
      "HEAD",
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const pkt = (text: string) =>
  (text.length + 4).toString(16).padStart(4, "0") + text;

export const REPOSITORY_ID = 7;
export const INSTALLATION_ID = 12;

/** GitHub with one repository and one app installation. Other addresses keep
 * the transport that was there before. */
export function privateGithub(archive: Buffer, commit: string) {
  const transport = globalThis.fetch;
  const github = {
    name: "acme/secret",
    private: true,
    ownerId: 100,
    installed: true,
    suspended: false,
    included: true,
    userCanRead: true,
    down: false,
    commit,
    requests: [] as string[],
    tokens: [] as unknown[],
    restore: () => {
      globalThis.fetch = transport;
    },
  };
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (
      !/^(api\.|raw\.githubusercontent\.)?github(usercontent)?\.com$/.test(
        url.hostname,
      )
    )
      return transport(input, init);
    github.requests.push(`${request.method} ${url.hostname}${url.pathname}`);
    if (github.down) return new Response("", { status: 503 });
    const token = request.headers.get("authorization") ?? "";
    if (url.hostname === "github.com") {
      const name = url.pathname.replace(".git/git-upload-pack", "").slice(1);
      const allowed =
        !github.private ||
        token ===
          `Basic ${Buffer.from("x-access-token:one-repository").toString("base64")}`;
      if (name !== github.name || !allowed)
        return new Response("", { status: 401 });
      const wanted = [
        ...(await request.text()).matchAll(/ref-prefix (\S+)/g),
      ].map((match) => match[1]!);
      const refs = [
        [`${github.commit} HEAD symref-target:refs/heads/main`, "HEAD"],
        [`${github.commit} refs/heads/main`, "refs/heads/main"],
        [`${github.commit} refs/heads/next`, "refs/heads/next"],
      ];
      return new Response(
        refs
          .filter(([, name]) =>
            wanted.some((prefix) => name!.startsWith(prefix)),
          )
          .map(([line]) => pkt(`${line}\n`))
          .join("") + "0000",
      );
    }
    if (
      url.pathname === `/app/installations/${INSTALLATION_ID}/access_tokens`
    ) {
      const body = await request.json();
      github.tokens.push(body);
      if (!github.installed) return new Response("{}", { status: 404 });
      if (github.suspended) return new Response("{}", { status: 403 });
      if (!github.included) return new Response("{}", { status: 422 });
      return Response.json({
        token: "one-repository",
        permissions: { contents: "read", metadata: "read" },
        repositories: [{ id: REPOSITORY_ID }],
      });
    }
    if (url.pathname === `/user/installations/${INSTALLATION_ID}/repositories`)
      return Response.json({
        total_count: 1,
        repositories: [
          {
            id: REPOSITORY_ID,
            full_name: github.name,
            private: github.private,
          },
        ],
      });
    if (url.pathname === `/repositories/${REPOSITORY_ID}`) {
      assert.equal(token, "Bearer user-token");
      return github.userCanRead
        ? Response.json({
            id: REPOSITORY_ID,
            full_name: github.name,
            private: github.private,
            owner: { id: github.ownerId },
          })
        : new Response("{}", { status: 404 });
    }
    if (url.pathname === `/repos/${github.name}/tarball/${github.commit}`) {
      assert.equal(token, "Bearer one-repository");
      return new Response(new Uint8Array(archive));
    }
    return new Response("{}", { status: 404 });
  };
  return github;
}
