import { configureDiscordApplication } from "../src/discord-application.ts";

const result = await configureDiscordApplication({
  guilds: process.argv.slice(2),
});
console.log(
  `Discord now sends interactions to ${result.url}. /lux is registered in every server.`,
);
