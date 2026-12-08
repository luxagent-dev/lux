import { discordSlashDefinition } from "./discord-slash.ts";

export async function configureDiscordApplication(
  {
    origin = process.env.APP_ORIGIN,
    application = process.env.DISCORD_APPLICATION_ID,
    token = process.env.DISCORD_BOT_TOKEN,
    guilds = process.env.DISCORD_GUILD_ID ? [process.env.DISCORD_GUILD_ID] : [],
  } = {},
  transport: typeof fetch = fetch,
) {
  if (!token || !application || !origin)
    throw new Error("Discord application configuration is missing.");
  if (
    !/^\d{15,22}$/.test(application) ||
    guilds.some((guild) => !/^\d{15,22}$/.test(guild))
  )
    throw new Error("Invalid Discord application or server ID.");
  const endpoint = new URL("/api/integrations/discord/interactions", origin);
  if (endpoint.protocol !== "https:")
    throw new Error("APP_ORIGIN must use HTTPS for Discord interactions.");
  async function discord(method: string, path: string, body: unknown) {
    const response = await transport(`https://discord.com/api/v10${path}`, {
      method,
      headers: {
        authorization: `Bot ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    await response.body?.cancel();
    if (!response.ok)
      throw new Error(`Discord ${method} ${path} failed (${response.status}).`);
  }
  // Discord first validates the new URL with a signed ping. The remaining
  // writes are idempotent; no message, model session or persistent worker starts.
  await discord("PATCH", "/applications/@me", {
    interactions_endpoint_url: endpoint.href,
  });
  await discord("PUT", `/applications/${application}/commands`, [
    discordSlashDefinition().toJSON(),
  ]);
  for (const guild of new Set(guilds))
    await discord(
      "PUT",
      `/applications/${application}/guilds/${guild}/commands`,
      [],
    );
  return {
    configured: true as const,
    applicationId: application,
    url: endpoint.href,
  };
}
