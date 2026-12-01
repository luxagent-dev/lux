import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
const directory = fileURLToPath(
  new URL("../test/fixtures/ui-media/", import.meta.url),
);
const recipes = [
  ["review.mp4", "color=c=0x28485a:s=640x400:d=2"],
  ["review.png", "color=c=0x28485a:s=640x400"],
  ["portrait.mp4", "color=c=0x28485a:s=390x844:d=8"],
  ["description.mp4", "color=c=0x28485a:s=1100x620:d=3"],
  ["description.png", "color=c=0x28485a:s=300x180"],
  ["responsive.png", "color=c=0x28485a:s=1280x900"],
  ["recording.mp4", "color=c=0x333333:s=480x320:d=2"],
];
await mkdir(directory, { recursive: true });
const fixtures = {};
for (const [name, input] of recipes) {
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    input,
    ...(name.endsWith(".png")
      ? ["-frames:v", "1", "-threads", "1"]
      : ["-pix_fmt", "yuv420p"]),
    "-y",
    directory + name,
  ];
  execFileSync("ffmpeg", args);
  const probe = JSON.parse(
    execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_name,width,height,pix_fmt:format=duration",
        "-of",
        "json",
        directory + name,
      ],
      { encoding: "utf8" },
    ),
  );
  const dimensions = /s=(\d+)x(\d+)/.exec(input);
  if (
    probe.streams[0].width !== Number(dimensions[1]) ||
    probe.streams[0].height !== Number(dimensions[2])
  )
    throw Error("Fixture dimensions changed.");
  const duration = /:d=(\d+)/.exec(input);
  if (
    duration &&
    Math.abs(Number(probe.format.duration) - Number(duration[1])) > 0.1
  )
    throw Error("Fixture duration changed.");
  fixtures[name] = {
    input,
    sha256: createHash("sha256")
      .update(await readFile(directory + name))
      .digest("hex"),
    media: probe,
  };
}
await writeFile(
  directory + "manifest.json",
  JSON.stringify(
    {
      command: "node scripts/create-test-media.mjs",
      ffmpeg: execFileSync("ffmpeg", ["-version"], { encoding: "utf8" }).split(
        "\n",
      )[0],
      fixtures,
    },
    null,
    2,
  ) + "\n",
);
