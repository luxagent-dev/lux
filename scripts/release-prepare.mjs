import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";

// Independent builds may overlap; promotion still waits for both to pass.
const children = new Set();
let interrupted = false;
const stop = () => {
  interrupted = true;
  for (const child of children) {
    if (!child.pid) continue;
    try {
      if (process.platform === "win32") child.kill("SIGTERM");
      else process.kill(-child.pid, "SIGTERM");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
const tasks = ["release", "release-discord"].map(
  (name) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [`scripts/${name}.mjs`, "prepare"],
        { stdio: "inherit", detached: process.platform !== "win32" },
      );
      children.add(child);
      child.once("error", reject);
      child.once("exit", (code) => {
        children.delete(child);
        if (code === 0) resolve();
        else {
          stop();
          reject(new Error(`${name} preparation failed (${code}).`));
        }
      });
    }),
);
try {
  const results = await Promise.allSettled(tasks);
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
  assert(!interrupted, "Release preparation was interrupted.");
  const receipt = JSON.parse(await readFile("release-receipt.json", "utf8"));
  try {
    const image = JSON.parse(await readFile("discord-image.json", "utf8"));
    assert.equal(image.sha, receipt.sha);
    receipt.discordPrepared = image;
    await writeFile(
      "release-receipt.json",
      JSON.stringify(receipt, null, 2) + "\n",
    );
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
} finally {
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
}
