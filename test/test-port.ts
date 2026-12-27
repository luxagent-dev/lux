import { once } from "node:events";
import { createServer } from "node:net";

// Some children need their origin before startup. The first socket of each
// block stays bound for the life of the test process. This covers split cases
// and other checkouts on the same host, even when both ask at once.
const base = 12000;
const size = 33;
const blocks = Math.floor((32768 - base) / size);

export async function reservePorts(first: number) {
  for (let i = 0; i < blocks; i++) {
    const start = base + ((first + i) % blocks) * size;
    const guard = createServer((socket) => socket.destroy());
    try {
      guard.listen(start, "127.0.0.1");
      await once(guard, "listening");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") continue;
      throw error;
    }
    guard.unref();
    let port = start + 1;
    return {
      next() {
        if (port >= start + size)
          throw new Error("No test ports left in this block.");
        return port++;
      },
      close: () => guard.close(),
    };
  }
  throw new Error("All test port blocks are in use.");
}

let block: ReturnType<typeof reservePorts> | undefined;
export async function testPort() {
  console.log("PORT first block", 0);
  block ??= reservePorts(0);
  return (await block).next();
}
