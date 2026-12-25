import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import {
  buildKeys,
  namesInArchive,
  privateSettings,
} from "./ci-shared-app.mjs";
const keys = (await buildKeys(".")).map((key, i) => [`key ${i + 1}`, key]);
const settings = privateSettings({
  ...parseEnv(readFileSync(".vercel/.env.production.local", "utf8")),
  VERCEL_TOKEN: "standin" + "token0123456789",
});
const count = async (file, names) => (await namesInArchive(file, names)).length;
console.log(`KEYS private settings searched for: ${settings.length}`);
console.log(
  `KEYS shared copy: ${await count("next-build.tgz", keys)} of ${keys.length} keys, settings found: ${(await namesInArchive("next-build.tgz", settings)).join(", ") || "none"}`,
);
console.log(
  `KEYS deployable output: ${await count("vercel-build.tgz", keys)} of ${keys.length} keys, settings found: ${(await namesInArchive("vercel-build.tgz", settings)).join(", ") || "none"}`,
);
