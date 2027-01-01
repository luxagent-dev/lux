import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Review } from "../src/reviews.ts";
import { createLux } from "./local-server.ts";

// Local evidence preview only: no GitHub writes or agent runs.
export async function portraitPreview(
  directory: string,
  media: string,
  port = 0,
  reviews?: Review[],
) {
  const app = await createLux({ directory, port, worker: false });
  const original = app.server.listeners("request")[0] as any;
  app.server.removeAllListeners("request");
  app.server.on("request", async (req, res) => {
    const url = new URL(req.url || "/", app.origin);
    if (
      url.pathname === "/portrait/before.mp4" ||
      url.pathname === "/portrait/after.mp4"
    ) {
      const data = await readFile(
        join(
          media,
          url.pathname.includes("before") ? "before.mp4" : "after.mp4",
        ),
      );
      const match = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
      const start = match ? Number(match[1]) : 0;
      const end = match?.[2]
        ? Math.min(Number(match[2]), data.length - 1)
        : data.length - 1;
      if (
        (req.headers.range && !match) ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start > end ||
        start >= data.length
      ) {
        res.writeHead(416, { "content-range": `bytes */${data.length}` });
        res.end();
        return;
      }
      res.writeHead(match ? 206 : 200, {
        "content-type": "video/mp4",
        "accept-ranges": "bytes",
        "content-length": end - start + 1,
        ...(match
          ? { "content-range": `bytes ${start}-${end}/${data.length}` }
          : {}),
      });
      res.end(data.subarray(start, end + 1));
      return;
    }
    if (url.pathname === "/portrait/example.png") {
      const data = await readFile(join(media, "example.png"));
      res.writeHead(200, { "content-type": "image/png" });
      res.end(data);
      return;
    }
    if (!/^\/api\/(reviews|deployments\/github)/.test(url.pathname))
      return original(req, res);
    let result: unknown;
    if (url.pathname.endsWith("/preview-checks")) result = { checks: [] };
    else if (url.pathname === "/api/deployments/github")
      result = {
        configured: true,
        installations: [{ installation_id: 42, account_login: "gholtzap" }],
        rules: [],
      };
    else if (url.pathname.endsWith("/repositories"))
      result = {
        repositories: [{ id: 1, full_name: "gholtzap/hexmix" }],
        hasMore: false,
      };
    else if (url.pathname.endsWith("/search"))
      result = {
        repository: "gholtzap/hexmix",
        targetBranch: "main",
        hasMore: false,
        bugs: reviews ?? [
          {
            id: "87",
            title:
              "Show deleted files in Trash regardless of collection filters",
            sha: "5a97b263615fcfe247fa4d69dde0e3d4ef7ec7ad",
            url: "https://github.com/gholtzap/hexmix/pull/87",
            draft: false,
            author: "gholtzap",
            evidence: {
              kind: "video",
              commit: "5a97b263615fcfe247fa4d69dde0e3d4ef7ec7ad",
              before: app.origin + "/portrait/before.mp4",
              after: app.origin + "/portrait/after.mp4",
              summary: [
                "Moving a file to Trash should make it appear in Trash.",
                "## Steps to reproduce",
                "1. Open **Space** in the chatbot preview.\n2. Move `Project plan.md` to Trash.",
                "### Before the fix",
                "Trash appears empty. Read the [pull request](https://github.com/gholtzap/hexmix/pull/87).",
                "- Select Favorites.\n- Open Trash.",
                '```json\n{"file": "Project plan.md"}\n```',
                "<script>alert('unsafe')</script>",
                '<img src=x onerror="alert(1)">',
                "[Unsafe link](javascript:alert%281%29)",
                ...Array.from(
                  { length: 16 },
                  (_, i) =>
                    `### Check ${i + 1}\nConfirm that the deleted file appears in Trash. Keep the recording visible while you read these steps.`,
                ),
                "### End of description",
              ].join("\n\n"),
              steps: [
                "Move Project plan.md to Trash.",
                "Select Favorites, then open Trash.",
                "Check whether Project plan.md appears.",
              ],
              focus: {
                before: { x: 0, y: 0, width: 100, height: 55 },
                after: { x: 0, y: 0, width: 100, height: 55 },
              },
              moments: [
                { time: 3.7, label: "Select Favorites" },
                { time: 6.4, label: "Open Trash" },
              ],
            },
          },
        ],
      };
    else {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: "Review actions are disabled in this local preview.",
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(result));
  });
  return app;
}
