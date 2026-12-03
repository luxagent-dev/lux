// Builds the logo files in brand/brand.json from the source artwork.
//   node scripts/brand-assets.ts          write public/brand/*.png
//   node scripts/brand-assets.ts --check  fail if a committed file differs
// The source is ink on transparency with a faint white edge from its original
// background. Each pixel's ink coverage is opacity × darkness, so recolored
// files keep the drawing's soft edges without a light halo on dark surfaces.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { chromium, type Page } from "playwright";

type LogoFile = {
  path: string;
  url: string;
  ink: string;
  background?: string;
  size?: number;
  logoWidth?: number;
  use: string;
};
export type Brand = {
  name: string;
  summary: string;
  logo: { source: string; files: LogoFile[]; rules: string[] };
  colors: {
    roles: {
      name: string;
      token: string;
      light: string;
      dark: string;
      use: string;
    }[];
  };
  typography: { policy: string; rules: string[] };
  voice: { rules: string[] };
};

export const readBrand = (root = process.cwd()) =>
  JSON.parse(readFileSync(resolve(root, "brand/brand.json"), "utf8")) as Brand;

const base64 = (path: string) => readFileSync(path).toString("base64");

// Draws one file in the page and returns it as PNG base64.
async function render(page: Page, source: string, file: LogoFile) {
  return page.evaluate(
    async ({ source, file }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${source}`;
      await image.decode();
      const sourceCanvas = new OffscreenCanvas(image.width, image.height);
      const context = sourceCanvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, image.width, image.height);
      const ink = [1, 3, 5].map((index) =>
        parseInt(file.ink.slice(index, index + 2), 16),
      );
      const data = pixels.data;
      for (let index = 0; index < data.length; index += 4) {
        const darkness =
          1 - (data[index]! + data[index + 1]! + data[index + 2]!) / 765;
        data[index + 3] = Math.round(data[index + 3]! * darkness);
        [data[index], data[index + 1], data[index + 2]] = ink as [
          number,
          number,
          number,
        ];
      }
      context.putImageData(pixels, 0, 0);
      let output = sourceCanvas;
      if (file.size) {
        output = new OffscreenCanvas(file.size, file.size);
        const square = output.getContext("2d")!;
        square.fillStyle = file.background!;
        square.fillRect(0, 0, file.size, file.size);
        square.imageSmoothingQuality = "high";
        const width = file.size * file.logoWidth!;
        const height = (width * image.height) / image.width;
        square.drawImage(
          sourceCanvas,
          (file.size - width) / 2,
          (file.size - height) / 2,
          width,
          height,
        );
      }
      const blob = await output.convertToBlob({ type: "image/png" });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary);
    },
    { source, file },
  );
}

// Returns the share of pixels that differ by more than 2 levels in any channel.
async function difference(page: Page, a: string, b: string) {
  return page.evaluate(
    async ({ a, b }) => {
      const pixels = async (value: string) => {
        const image = new Image();
        image.src = `data:image/png;base64,${value}`;
        await image.decode();
        const canvas = new OffscreenCanvas(image.width, image.height);
        const context = canvas.getContext("2d")!;
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, image.width, image.height);
      };
      const [first, second] = await Promise.all([pixels(a), pixels(b)]);
      if (first.width !== second.width || first.height !== second.height)
        return 1;
      let changed = 0;
      for (let index = 0; index < first.data.length; index += 4)
        for (let channel = 0; channel < 4; channel++)
          if (
            Math.abs(
              first.data[index + channel]! - second.data[index + channel]!,
            ) > 2
          ) {
            changed++;
            break;
          }
      return changed / (first.width * first.height);
    },
    { a, b },
  );
}

export async function buildBrandAssets({
  check = false,
  root = process.cwd(),
} = {}) {
  const brand = readBrand(root);
  const source = base64(resolve(root, brand.logo.source));
  const browser = await chromium.launch();
  const stale: string[] = [];
  try {
    const page = await browser.newPage();
    for (const file of brand.logo.files) {
      const target = resolve(root, file.path);
      const png = await render(page, source, file);
      if (!check) {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, Buffer.from(png, "base64"));
      } else if (
        !existsSync(target) ||
        (await difference(page, png, base64(target))) > 0.001
      )
        stale.push(file.path);
    }
  } finally {
    await browser.close();
  }
  return { files: brand.logo.files.map((file) => file.path), stale };
}

if (import.meta.main) {
  const check = process.argv.includes("--check");
  const { files, stale } = await buildBrandAssets({ check });
  if (stale.length) {
    console.error(
      `These brand files don't match brand/brand.json. Run node scripts/brand-assets.ts:\n${stale.join("\n")}`,
    );
    process.exit(1);
  }
  console.log(
    check
      ? `Brand files are current: ${files.join(", ")}`
      : `Wrote ${files.join(", ")}`,
  );
}
