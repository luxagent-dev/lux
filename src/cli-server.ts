import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import * as z from "zod";
import {
  cliConfigPath,
  readCliConfig,
  removeCliConfig,
  writeCliConfig,
} from "./cli-config.ts";

// Which Lux server the lux command talks to, and with which API token.
// LUX_API_TOKEN (with LUX_URL) wins over the server saved by lux login, so
// scripts and agents never depend on a person's saved sign-in.
export const HOSTED_SERVER = "https://luxagent.dev";
const FILE = "server.json";
const TOKEN = /^lux_[A-Za-z0-9_-]{43}$/;

export type ServerConnection = { base: URL; token: string };

const savedSchema = z
  .object({ url: z.string(), token: z.string().regex(TOKEN) })
  .strict();

export function serverAddress(text: string, setting = "The server address") {
  let base: URL;
  try {
    base = new URL(
      /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`,
    );
  } catch {
    throw Error(`${setting} is not a valid URL.`);
  }
  if (
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    base.pathname !== "/"
  )
    throw Error(`${setting} must be an origin without credentials or a path.`);
  if (
    base.protocol !== "https:" &&
    !(
      base.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)
    )
  )
    throw Error(`${setting} requires HTTPS, except for local development.`);
  return base;
}

export async function serverConnection(): Promise<ServerConnection> {
  const token = process.env.LUX_API_TOKEN?.trim();
  if (token) {
    if (/\s/.test(token))
      throw Error("LUX_API_TOKEN must be a single Lux API token.");
    return {
      base: serverAddress(process.env.LUX_URL || HOSTED_SERVER, "LUX_URL"),
      token,
    };
  }
  const saved = await readCliConfig(FILE, savedSchema).catch(() => {
    throw Error(
      `The saved sign-in at ${cliConfigPath(FILE)} is unreadable. Run lux logout, then lux login.`,
    );
  });
  if (!saved)
    throw Error(
      "Run lux login <server address> to sign in, or set LUX_API_TOKEN.",
    );
  return { base: serverAddress(saved.url), token: saved.token };
}

// lux login <server> reads the token from standard input so it never appears
// in shell history or the process list.
export async function login(args: string[], input = process.stdin) {
  if (args.length !== 1)
    throw Error(
      "Use lux login <server address>, for example lux login lux.example.com.",
    );
  const base = serverAddress(args[0]!);
  const token = (await readToken(base, input)).trim();
  if (!TOKEN.test(token))
    throw Error("That isn't a Lux API token. Tokens start with lux_.");
  const response = await fetch(new URL("/api/v1/agents", base), {
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  }).catch(() => {
    throw Error(`Couldn't reach ${base.origin}.`);
  });
  if (response.status === 401)
    throw Error(`${base.origin} didn't accept that token.`);
  if (!response.ok)
    throw Error(`${base.origin} answered with HTTP ${response.status}.`);
  await writeCliConfig(FILE, { url: base.origin, token });
  return { server: base.origin, signedIn: true };
}

export async function logout(args: string[]) {
  if (args.length) throw Error("lux logout takes no arguments.");
  const saved = await readCliConfig(FILE, savedSchema).catch(() => undefined);
  await removeCliConfig(FILE);
  return {
    ...(saved ? { server: saved.url } : {}),
    signedIn: false,
    note: "The token still works until you revoke it in Settings > Lux API tokens.",
  };
}

async function readToken(base: URL, input: NodeJS.ReadStream) {
  if (!input.isTTY) {
    let text = "";
    for await (const chunk of input) text += chunk;
    return text;
  }
  process.stderr.write(
    `Create a token at ${base.origin} in Settings > Lux API tokens, then paste it here: `,
  );
  // Read from the terminal without echoing the token.
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const reader = createInterface({ input, output: silent, terminal: true });
  try {
    return await reader.question("");
  } finally {
    reader.close();
    process.stderr.write("\n");
  }
}
