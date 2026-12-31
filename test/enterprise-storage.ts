import assert from "node:assert/strict";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
// The S3 operations Lux uses, on objects held in memory.
async function answerStorage(
  req: IncomingMessage,
  res: ServerResponse,
  objects: Map<string, Buffer>,
  rejectDelete = false,
) {
  const url = new URL(req.url!, "http://fixture");
  const key = url.pathname.split("/").slice(2).join("/");
  if (req.method === "PUT") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.headers["if-none-match"] === "*" && objects.has(key))
      return res.writeHead(412).end();
    objects.set(key, Buffer.concat(chunks));
    return res.writeHead(200, { ETag: '"offline"' }).end();
  }
  if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
    const prefix = url.searchParams.get("prefix") || "",
      after = url.searchParams.get("continuation-token") || "";
    const limit = Number(url.searchParams.get("max-keys"));
    assert(limit > 0 && limit <= 100);
    const keys = [...objects.keys()]
        .filter((k) => k.startsWith(prefix) && k > after)
        .sort(),
      page = keys.slice(0, limit),
      more = keys.length > limit;
    return res
      .writeHead(200, { "content-type": "application/xml" })
      .end(
        `<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>` : ""}${page.map((k) => `<Contents><Key>${k}</Key></Contents>`).join("")}</ListBucketResult>`,
      );
  }
  if (req.method === "GET") {
    const bytes = objects.get(key);
    if (!bytes)
      return res
        .writeHead(404, { "content-type": "application/xml" })
        .end("<Error><Code>NoSuchKey</Code></Error>");
    return res
      .writeHead(200, {
        "content-type": "application/json",
        "content-length": bytes.length,
      })
      .end(bytes);
  }
  if (req.method === "POST" && url.searchParams.has("delete")) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const keys = [
      ...Buffer.concat(chunks)
        .toString()
        .matchAll(/<Key>([^<]+)<\/Key>/g),
    ].map((m) => m[1]!);
    assert(keys.length <= 100);
    const rejected = rejectDelete ? keys[0] : undefined;
    for (const k of keys) if (k !== rejected) objects.delete(k);
    return res.writeHead(200, { "content-type": "application/xml" }).end(
      `<DeleteResult>${keys
        .filter((k) => k !== rejected)
        .map((k) => `<Deleted><Key>${k}</Key></Deleted>`)
        .join(
          "",
        )}${rejected ? `<Error><Key>${rejected}</Key><Code>AccessDenied</Code></Error>` : ""}</DeleteResult>`,
    );
  }
  return res.writeHead(500).end("Unexpected storage operation");
}
// Points evidence storage at this process, whatever the shell is set up for.
// Nothing can reach a real bucket: the address and the key are both local.
export async function localStorage() {
  const objects = new Map<string, Buffer>();
  const server = createServer((req, res) =>
    answerStorage(req, res, objects).catch((error) => res.destroy(error)),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // A test that forgets to close it still ends.
  server.unref();
  useStorage(server);
  return {
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
function useStorage(server: Server) {
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  delete process.env.AWS_PROFILE;
  delete process.env.AWS_SESSION_TOKEN;
  Object.assign(process.env, {
    AWS_ENDPOINT_URL_S3: origin,
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "local-test",
    AWS_SECRET_ACCESS_KEY: "local-test",
    S3_BUCKET: "lux-test",
  });
  return origin;
}
// Offline HTTP boundaries for S3 and model-provider deletion. Unrecognised
// external requests fail; no test can allocate a real model or sandbox.
export async function enterpriseStorage(
  accountReply?: (url: URL) => Response | undefined,
) {
  const objects = new Map<string, Buffer>();
  const state = {
    rejectDelete: false,
    providerStatus: 200,
    providerDeletes: 0,
    modelReads: 0,
    providerEvents: [] as unknown[],
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://fixture");
    if (url.pathname.startsWith("/provider/")) {
      if (req.method === "GET" && /\/models\/[^/]+$/.test(url.pathname)) {
        state.modelReads++;
        return res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            id: url.pathname.split("/").at(-1),
            object: "model",
            created: 0,
            owned_by: "offline",
          }),
        );
      }
      if (req.method === "DELETE" && /\/sessions\/[^/]+$/.test(url.pathname)) {
        state.providerDeletes++;
        return res
          .writeHead(state.providerStatus, {
            "content-type": "application/json",
          })
          .end(
            JSON.stringify(
              state.providerStatus === 200
                ? {
                    id: url.pathname.split("/").at(-1),
                    object: "agent.session.deleted",
                    deleted: true,
                  }
                : {
                    error: {
                      message: "Offline provider unavailable",
                      type: "server_error",
                    },
                  },
            ),
          );
      }
      if (req.method === "POST" && url.pathname.endsWith("/events")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        state.providerEvents.push(JSON.parse(Buffer.concat(chunks).toString()));
        return res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ object: "list", data: [] }));
      }
      return res.writeHead(500).end("Unexpected provider operation");
    }
    return answerStorage(req, res, objects, state.rejectDelete);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = useStorage(server);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init),
      url = new URL(request.url);
    if (["api.openai.com", "api.anthropic.com"].includes(url.hostname))
      return originalFetch(`${origin}/provider${url.pathname}${url.search}`, {
        method: request.method,
        headers: request.headers,
        body: request.body ? await request.arrayBuffer() : undefined,
        signal: request.signal,
      });
    if (["127.0.0.1", "localhost"].includes(url.hostname))
      return originalFetch(input, init);
    const account = accountReply?.(url);
    if (account) return account;
    throw Error("Unexpected external request in data controls journey.");
  };
  return {
    objects,
    state,
    close: async () => {
      globalThis.fetch = originalFetch;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
