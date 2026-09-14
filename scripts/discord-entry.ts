import { mkdirSync, chownSync } from "node:fs";
import { dirname } from "node:path";
import { runDiscordBot } from "../src/discord-bot.ts";

// Fly mounts a new volume as root. Drop privileges before reading credentials.
if (process.getuid?.() === 0) {
  const directory = dirname(
    process.env.DISCORD_STATE_PATH || "/data/discord.sqlite",
  );
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chownSync(directory, 1000, 1000);
  process.setgid!(1000);
  process.setuid!(1000);
}
await runDiscordBot();
