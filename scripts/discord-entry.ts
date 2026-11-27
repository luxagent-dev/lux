import { mkdirSync, chownSync } from "node:fs";
import { dirname } from "node:path";
import { runDiscordBot } from "../src/discord-bot.ts";
import { log, flushLogs } from "../src/operational-logs.ts";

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
try {
  await runDiscordBot();
} catch (error) {
  log.error("Discord startup failed", error);
  await flushLogs();
  process.exitCode = 1;
}
