// Saves three kinds of evidence through the real evidence store and prints the
// bytes S3 received for each: a browser screenshot (a real Chromium JPEG at
// the quality Lux uses), a page inspection with its text and accessibility
// tree, and an HTTP response with a JSON body. Each is read back unchanged.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { putEvidence, readEvidence } from "../../../src/evidence-bucket.ts";
import type { Evidence } from "../../../src/domain.ts";

const received = new Map<string, { body: Buffer; encoding?: string }>();
const s3 = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const key = req.url!.split("?")[0];
  if (req.method === "PUT") {
    received.set(key, {
      body: Buffer.concat(chunks),
      encoding: req.headers["content-encoding"],
    });
    res.writeHead(200, { ETag: '"x"' }).end();
    return;
  }
  const object = received.get(key)!;
  res
    .writeHead(200, {
      "Content-Length": object.body.length,
      ...(object.encoding ? { "Content-Encoding": object.encoding } : {}),
    })
    .end(object.body);
});
await new Promise<void>((resolve) => s3.listen(0, "127.0.0.1", resolve));
Object.assign(process.env, {
  AWS_REGION: "us-east-1",
  AWS_ACCESS_KEY_ID: "local",
  AWS_SECRET_ACCESS_KEY: "local",
  S3_BUCKET: "lux-measure",
  AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${(s3.address() as { port: number }).port}`,
});

// A deterministic store page: a header, a product grid, and an order table.
const rows = Array.from(
  { length: 24 },
  (_, index) =>
    `<tr><td>Order ${1000 + index}</td><td>${["Paid", "Pending", "Refunded"][index % 3]}</td><td>$${(19.5 * (index + 1)).toFixed(2)}</td><td>Customer ${index}</td></tr>`,
).join("");
const products = Array.from(
  { length: 8 },
  (_, index) =>
    `<div class="card" style="background:hsl(${index * 45},60%,85%)"><h3>Product ${index}</h3><p>Lightweight item with free shipping and returns.</p><button>Add to cart</button></div>`,
).join("");
const html = `<style>body{font:15px system-ui;margin:24px}.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}.card{padding:12px;border-radius:8px}table{width:100%;border-collapse:collapse}td{border-bottom:1px solid #ddd;padding:6px}</style>
<header><h1>Acme store</h1><nav>Home · Orders · Account · Help</nav></header><div class="grid">${products}</div><h2>Recent orders</h2><table>${rows}</table>`;
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.setContent(html);
const jpeg = await page.screenshot({ type: "jpeg", quality: 40 });
const text = await page.innerText("body");
const accessibility = await page.locator("body").ariaSnapshot();
await browser.close();

const runId = randomUUID();
const base = (kind: string) => ({
  id: randomUUID(),
  runId,
  kind,
  phase: "explore",
  createdAt: "2026-12-01T00:00:00.000Z",
});
const samples: Record<string, unknown> = {
  screenshot: {
    ...base("browser"),
    action: { type: "screenshot" },
    observation: {
      url: "https://shop.example/orders",
      title: "Acme store",
      screenshot: { mediaType: "image/jpeg", data: jpeg.toString("base64") },
    },
  },
  pageInspection: {
    ...base("browser"),
    action: { type: "inspect" },
    observation: {
      url: "https://shop.example/orders",
      title: "Acme store",
      text,
      accessibility,
    },
  },
  httpResponse: {
    ...base("http"),
    action: { method: "GET", url: "https://shop.example/api/orders" },
    observation: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        Array.from({ length: 60 }, (_, index) => ({
          id: `ord_${100000 + index}`,
          status: ["paid", "pending", "refunded"][index % 3],
          totalCents: 1950 * (index + 1),
          currency: "usd",
          customer: { id: `cus_${index}`, email: `buyer${index}@example.com` },
          createdAt: new Date(
            Date.UTC(2026, 10, 1 + (index % 28)),
          ).toISOString(),
        })),
      ),
    },
  },
};
const result: Record<string, { jsonBytes: number; storedBytes: number }> = {};
for (const [name, evidence] of Object.entries(samples)) {
  const saved = await putEvidence("clerk:measure", evidence as Evidence);
  const read = await readEvidence(
    "clerk:measure",
    runId,
    (evidence as { id: string }).id,
    saved.key,
    saved.hash,
  );
  if (JSON.stringify(read) !== JSON.stringify(evidence))
    throw new Error(name + " did not read back unchanged");
  result[name] = {
    jsonBytes: Buffer.byteLength(JSON.stringify(evidence)),
    storedBytes: received.get(`/lux-measure/${saved.key}`)!.body.length,
  };
}
console.log(JSON.stringify(result, null, 2));
s3.close();
