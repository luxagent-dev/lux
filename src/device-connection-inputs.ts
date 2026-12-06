import * as z from "zod";

export const connectionRequestInput = z
  .object({
    id: z.string().uuid(),
    deviceName: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .refine(
        (value) =>
          Array.from(value).every(
            (character) =>
              character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
          ),
        "Use a single-line device name.",
      ),
  })
  .strict();

export type ConnectionRequestStatus =
  | "waiting"
  | "ready"
  | "expired"
  | "disconnected";
export type DeviceConnectionRequest = {
  id: string;
  deviceName: string;
  expiresAt: string;
  status: ConnectionRequestStatus;
  verifiedAt?: string;
  connection?: { id: string; name: string; expiresAt: string };
};

// Authoritative facts determine state; there is no separately writable ready flag.
// Waiting + matching live MCP read -> ready. Repeated proof returns the same
// result. Request expiry -> expired; revoked/expired grant -> disconnected.
export function connectionRequestState(
  input: {
    expiresAt: string;
    verifiedAt?: string | null;
    connectionExpiresAt?: string | null;
    revokedAt?: string | null;
  },
  now = Date.now(),
): ConnectionRequestStatus {
  if (Date.parse(input.expiresAt) <= now) return "expired";
  if (
    input.revokedAt ||
    (input.connectionExpiresAt && Date.parse(input.connectionExpiresAt) <= now)
  )
    return "disconnected";
  return input.verifiedAt && input.connectionExpiresAt ? "ready" : "waiting";
}

export function connectionSetupPrompt(
  origin: string,
  request: { id: string; deviceName: string },
  application: "codex" | "other" = "codex",
) {
  const address = new URL("/mcp", origin).href;
  const quotedAddress = `'${address.replaceAll("'", "'\\''")}'`;
  const client = application === "codex" ? "Codex" : "my agent application";
  const setup =
    application === "codex"
      ? `Inspect codex mcp list first and reuse an existing configuration for this exact server. Never overwrite a server configured for another URL; choose a free server name if lux is already taken. If configuration is missing, use Codex's supported CLI: codex mcp add lux --url ${quotedAddress}
If authorization is needed, use codex mcp login with the configured server name.`
      : "Reuse an existing configuration for this exact server. Otherwise use this application's supported remote HTTP MCP setup with OAuth sign-in; do not invent installation links or overwrite another server.";
  return `Connect Lux to ${client} on this device (${JSON.stringify(request.deviceName)}).
Server: ${address}
Setup request: ${request.id}

Check whether Lux tools are already available. ${setup}
Let me approve the requested account access in my browser. Do not copy credentials from another device or create a manual API token.
After setup, make the read-only MCP call lux_get_connection_requests_by_id with {"id":"${request.id}"}. Use the actual Lux MCP connection, not a browser or a fabricated result. If this chat needs a tool reload or a new turn, say so; configuration and OAuth success alone do not prove that tools are available.
Report ready only when the call returns status ready. If the request expires, ask me to start again in Lux. Do not start a test run, create projects or agents, or spend provider credits.`;
}
