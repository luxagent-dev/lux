// Failures: a page in the old accuracy page's style passes the design check; a
// new color, font, size, corner, or shadow on the homepage passes; the message
// doesn't name the rule; the homepage as it is fails; moving old code to
// another file fails; or the list of old styles can grow.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

const roots: string[] = [];
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lux-design-"));
  roots.push(root);
  for (const path of ["app", "web", "scripts/old-styles.json"])
    cpSync(path, join(root, path), { recursive: true });
});
after(() => roots.forEach((path) => rmSync(path, { recursive: true })));

function check(...options: string[]) {
  const run = spawnSync(
    process.execPath,
    ["scripts/check-design.mjs", root, ...options],
    { encoding: "utf8" },
  );
  return { passed: run.status === 0, text: run.stderr + run.stdout };
}
const homepage = (name: string) => join(root, "app/homepage", name);
const component = (classes: string, tag = "p") =>
  `export const Sample = () => <${tag} className="${classes}">Text</${tag}>;\n`;

test("the homepage passes, and so does a new part built from the guide", () => {
  writeFileSync(
    homepage("sample.tsx"),
    `import { Section } from "./ui.tsx";
export const Sample = () => (
  <Section label="Sample">
    {/* Pull request #131 */}
    <article className="rounded-[1.25rem] border border-line-strong bg-card p-6 text-[max(0.875rem,12px)] text-[#858585] hover:text-white">
      Pull request #131 changed "#128"
    </article>
  </Section>
);
`,
  );
  const { passed, text } = check();
  assert.ok(passed, text);
});

test("a page in the old accuracy page's style fails", () => {
  const page = "app/(public)/scores";
  mkdirSync(join(root, page));
  writeFileSync(
    join(root, page, "scores.module.css"),
    `.page {
  --real-medium: #7fdcff;
  --arguable: #f5c05a;
  color: var(--text-default);
}
`,
  );
  writeFileSync(
    join(root, page, "page.tsx"),
    `import styles from "./scores.module.css";
import { SitePage } from "../../site-frame";
export default function Scores() {
  return <SitePage><main className={styles.page}>69 of 86</main></SitePage>;
}
`,
  );
  const { passed, text } = check();
  assert.equal(passed, false);
  for (const problem of [
    /scores\.module\.css:2 "#7fdcff" is not an approved palette\. C2: .*\.landing/,
    /scores\.module\.css:3 "#f5c05a"/,
    /page\.tsx:1 "scores\.module\.css" is not an approved frame\. L1: .*SectionHeading/,
    /page\.tsx:2 "site-frame"/,
  ])
    assert.match(text, problem);
});

test("a new value on the homepage fails and names the rule", () => {
  const samples = [
    ["C2, C3, C4", "text-[#7fdcff]"],
    ["C2, C3, C4", "bg-[rgb(31_127_192/0.5)]"],
    ["C2, C3, C4", "text-blue-400"],
    ["T1", "font-[Georgia]"],
    ["T2", "text-[1.4rem]"],
    ["T2", "text-[0.875rem]"],
    ["T2", "text-sm"],
    ["T3", "font-bold"],
    ["S1", "rounded-[1rem]"],
    ["S1", "rounded-lg"],
    ["S2", "shadow-[0_1rem_2rem_#000]"],
    ["S2", "shadow-xl"],
  ];
  samples.forEach(([, classes], index) =>
    writeFileSync(homepage(`sample-${index}.tsx`), component(classes!)),
  );
  const { text } = check();
  samples.forEach(([rule, classes], index) =>
    assert.match(
      text,
      new RegExp(`sample-${index}\\.tsx:1 .*${rule}: `),
      classes,
    ),
  );
});

test("a new page heading, stylesheet, or font fails", () => {
  writeFileSync(
    homepage("sample.tsx"),
    `import "./sample.css";\n${component("serif", "h2")}`,
  );
  writeFileSync(homepage("fonts/Other.woff2"), "");
  const { text } = check();
  for (const rule of ["P1", "L1", "T1"])
    assert.match(text, new RegExp(`${rule}: `));
});

test("old code can move, and the list of old styles can't grow", () => {
  // "#8c8c8a" is one old gray in the replay player.
  const player = homepage("replay-player.tsx");
  const source = readFileSync(player, "utf8");
  assert.equal(source.split("#8c8c8a").length, 2);
  writeFileSync(player, source.replace("#8c8c8a", "#858585"));
  writeFileSync(homepage("marker.tsx"), component("bg-[#8c8c8a]", "i"));
  assert.match(check().text, /old-styles\.json is out of date.*--shrink/);
  check("--shrink");
  assert.ok(check().passed, "Moving an old style must pass.");

  // Another use of it is new.
  appendFileSync(homepage("marker.tsx"), component("bg-[#8c8c8a]", "b"));
  assert.match(check().text, /marker\.tsx:2 "#8c8c8a"/);
  // Writing it into the list by hand doesn't help.
  const path = join(root, "scripts/old-styles.json");
  const list = JSON.parse(readFileSync(path, "utf8"));
  list["app/homepage/marker.tsx"]["color #8c8c8a"] = 2;
  writeFileSync(path, JSON.stringify(list));
  assert.match(check().text, /The list only gets shorter/);

  // Once it's gone, the limit must come down with the list.
  writeFileSync(homepage("marker.tsx"), component("bg-[#858585]"));
  check("--shrink");
  assert.match(check().text, /Set OLD_USES .* so the list can't grow back/);
});
