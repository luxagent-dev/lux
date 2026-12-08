import { discordSlashDefinition } from "../src/discord-slash.ts";

// Points the Discord application at Lux and registers /lux in every server.
// Discord checks the endpoint with a signed request before it saves the URL.
// Pass the IDs of servers that still have the old server-only /lux command to
// remove it there.
const token = process.env.DISCORD_BOT_TOKEN;
const application = process.env.DISCORD_APPLICATION_ID;
const origin = process.env.APP_ORIGIN;
if (!token || !application || !origin)
  throw new Error(
    "Set DISCORD_BOT_TOKEN, DISCORD_APPLICATION_ID and APP_ORIGIN.",
  );
const guilds = process.argv.slice(2);
for (const guild of guilds)
  if (!/^\d{15,22}$/.test(guild))
    throw new Error(`Invalid server ID: ${guild}`);
const endpoint = new URL("/api/integrations/discord/interactions", origin);
if (endpoint.protocol !== "https:")
  throw new Error("APP_ORIGIN must use HTTPS for Discord interactions.");

async function discord(method: string, path: string, body: unknown) {
  const response = await fetch(`https://discord.com/api/v10${path}`, {
    method,
    headers: {
      authorization: `Bot ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const text = await response.text();
  if (!response.ok)
    throw new Error(
      `Discord ${method} ${path} failed: ${response.status} ${text}`,
    );
}

await discord("PATCH", "/applications/@me", {
  interactions_endpoint_url: endpoint.href,
});
await discord("PUT", `/applications/${application}/commands`, [
  discordSlashDefinition().toJSON(),
]);
for (const guild of guilds)
  await discord(
    "PUT",
    `/applications/${application}/guilds/${guild}/commands`,
    [],
  );
console.log(
  `Discord now sends interactions to ${endpoint.href}. /lux is registered in every server${guilds.length ? `, and removed from ${guilds.length} server-only registration${guilds.length === 1 ? "" : "s"}` : ""}.`,
);
