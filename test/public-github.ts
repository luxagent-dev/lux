const pkt = (text: string) =>
  (Buffer.byteLength(text) + 4).toString(16).padStart(4, "0") + text;

export const PUBLIC_COMMIT = "3f1c9a7e5b2d4c6f8091a2b3c4d5e6f708192a3b";

/** Stands in for GitHub's public Git address: repositories and their branches,
 * the first one the default. Any other repository looks private. */
export function publicGithub(repositories: Record<string, string[]>) {
  const transport = globalThis.fetch;
  const github = {
    down: false,
    /** Seconds that GitHub asks to wait. */
    limited: 0,
    restore: () => {
      globalThis.fetch = transport;
    },
  };
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname !== "github.com") return transport(input, init);
    if (github.limited)
      return new Response("", {
        status: 429,
        headers: { "retry-after": String(github.limited) },
      });
    if (github.down) return new Response("", { status: 503 });
    const name = /^\/([^/]+\/[^/]+)\.git\/git-upload-pack$/
      .exec(url.pathname)?.[1]
      ?.toLowerCase();
    const branches = name && repositories[name];
    if (!branches) return new Response("", { status: 401 });
    const prefixes = [
      ...(await request.text()).matchAll(/ref-prefix (\S+)/g),
    ].map((match) => match[1]!);
    const refs = [
      ...(branches.length
        ? [`HEAD symref-target:refs/heads/${branches[0]}`]
        : []),
      ...branches.map((branch) => `refs/heads/${branch}`),
    ].filter((ref) => prefixes.some((prefix) => ref.startsWith(prefix)));
    return new Response(
      `${refs.map((ref) => pkt(`${PUBLIC_COMMIT} ${ref}\n`)).join("")}0000`,
    );
  };
  return github;
}
