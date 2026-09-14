import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { z } from "zod";
import { createToken } from "../src/customer-access.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { discordConfigSchema } from "../src/discord-bot.ts";

// Operator setup uses the same token issuer and ownership rules as the Lux UI.
const [owner, userId, guildId, channelId, path = ".env"] =
  process.argv.slice(2);
z.string()
  .regex(/^clerk:user_[A-Za-z0-9]+$/)
  .parse(owner);
const store = new PostgresStore(owner!);
try {
  const existing = await store.query(
    "SELECT 1 FROM lux_openai_keys WHERE owner=$1 AND value IS NOT NULL AND validated AND deleted_at IS NULL",
    [owner],
  );
  if (!existing.rowCount)
    throw new Error(
      "The selected Lux account needs its own validated OpenAI key.",
    );
  const token = await createToken(store, {
    name: "Discord bot",
    scopes: ["read", "write", "run", "cleanup"],
    expiresInDays: 90,
  });
  try {
    const config = discordConfigSchema.parse({
      token: process.env.DISCORD_BOT_TOKEN,
      applicationId: process.env.DISCORD_APPLICATION_ID,
      guildId,
      channelId,
      userId,
      luxToken: token.token,
      origin: process.env.APP_ORIGIN,
      statePath: ".lux-discord/state.sqlite",
    });
    const values = {
      DISCORD_USER_ID: config.userId,
      DISCORD_GUILD_ID: config.guildId,
      DISCORD_CHANNEL_ID: config.channelId,
      DISCORD_LUX_ORIGIN: config.origin,
      DISCORD_LUX_API_TOKEN: config.luxToken,
    };
    let contents = readFileSync(path, "utf8");
    for (const [key, value] of Object.entries(values)) {
      const pattern = new RegExp(`^${key}=.*$`, "m");
      contents = pattern.test(contents)
        ? contents.replace(pattern, `${key}=${value}`)
        : contents.trimEnd() + `\n${key}=${value}\n`;
    }
    writeFileSync(path, contents, { mode: 0o600 });
    chmodSync(path, 0o600);
    console.log(
      `Discord configuration saved. Lux token ID: ${token.id}. Expires: ${token.expires_at.toISOString()}.`,
    );
  } catch (error) {
    await store.query(
      "UPDATE lux_customer_tokens SET revoked_at=now() WHERE owner=$1 AND id=$2",
      [owner, token.id],
    );
    throw error;
  }
} finally {
  await database().end();
}
