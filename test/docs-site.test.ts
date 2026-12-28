// The docs are their own app in docs/. Failures: the API description, colors or
// fonts there fall behind the product, a link goes nowhere, a page has no place
// in the sidebar, or a page names a button that the product no longer has.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { navigation } from "../docs/lib/navigation.ts";
import { API_FILE, docsApi, docsPages } from "../scripts/docs-api.ts";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const pages = docsPages();
const listed = navigation.flatMap((group) =>
  group.pages.flatMap(({ href }) => (href ? [href] : [])),
);

test("the API description matches the code that serves the API", () => {
  assert.deepEqual(
    JSON.parse(readFileSync(API_FILE, "utf8")),
    JSON.parse(docsApi()),
    "Run node scripts/docs-api.ts and bun fmt docs/api.json",
  );
});

test("the docs use the product's colors and the homepage's fonts", () => {
  const flat = (css: string) => css.replace(/\s+/g, " ");
  const product = flat(read("web/style.css"));
  const tokens = flat(read("docs/app/docs.css")).match(
    /--console-[\w-]+: [^;]+;/g,
  );
  assert.ok(tokens && tokens.length > 10);
  for (const token of tokens)
    assert.ok(product.includes(token), `web/style.css has no ${token}`);
  for (const font of readdirSync(join(root, "docs/app/fonts")))
    assert.ok(
      readFileSync(join(root, "docs/app/fonts", font)).equals(
        readFileSync(join(root, "app/homepage/fonts", font)),
      ),
      `${font} differs from the homepage's`,
    );
});

test("each page is in the sidebar once, and each link has a page", () => {
  assert.deepEqual(listed.toSorted(), pages.map(({ href }) => href).toSorted());
  for (const { file, text } of pages)
    for (const [, path] of text.matchAll(/(?:\]\(|href=")(\/[^)"#]*)/g))
      assert.ok(listed.includes(path!), `${file} links to ${path}`);
});

test("each picture exists in both themes and says what it shows", () => {
  for (const { file, text } of pages)
    for (const [picture] of text.matchAll(/<Picture[^>]*\/>/g)) {
      const name = /name="([\w-]+)"/.exec(picture)?.[1];
      assert.match(picture, /alt="[^"]{20,}"/, file);
      for (const theme of ["dark", "light"])
        assert.ok(
          existsSync(join(root, `docs/public/pictures/${name}-${theme}.webp`)),
          `${file} has no ${theme} picture ${name}`,
        );
    }
});

test("names in bold are names people see in Lux", () => {
  const product = ["web", "src"]
    .flatMap((folder) =>
      readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })
        .filter((file) => /\.tsx?$/.test(file))
        .map((file) => read(join(folder, file))),
    )
    .join("\n")
    .replace(/\s+/g, " ");
  for (const { file, text } of pages)
    for (const [, name] of text.matchAll(/\*\*([^*]+)\*\*/g)) {
      const words = name!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      assert.match(
        product,
        new RegExp(`["'\`>] ?${words} ?["'\`<{]`),
        `${file} names ${name}, which Lux does not show`,
      );
    }
});
