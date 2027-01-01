// Failures: a page in the old accuracy page's style passes the design check; a
// new color, font, size, corner, or shadow on the homepage passes; the message
// doesn't name the rule; the homepage as it is fails; moving old code to
// another file fails; the list of old styles can grow; a page can restyle the
// dialog from outside its folder; or the list of components goes stale.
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
  for (const path of ["app", "web", "scripts/old-styles.json", "DESIGN.md"])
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

test("the values of the top bar pass there and nowhere else", () => {
  const bar = readFileSync(homepage("nav.css"), "utf8");
  for (const value of ["#b4b4b2", "1.375rem", "max(1rem, 16px)"])
    assert.ok(bar.includes(value), value);
  for (const [value, rule] of [
    [".x { color: #f2f2f0; }", "C2"],
    [".x { font-size: 1.375rem; }", "T2"],
    [".x { font: 500 max(1rem, 16px) / 1 var(--font-ui); }", "T2"],
    [".x { font: 500 max(1.3rem, 16px) / 1 var(--font-ui); }", "T2"],
    [".x { border-radius: 1px; }", "S1"],
  ] as const) {
    writeFileSync(homepage("sample.css"), value);
    assert.match(check().text, new RegExp(`sample\\.css:1 .*${rule}[:,]`));
  }
  writeFileSync(homepage("sample.css"), "");
  // The bar has no free choice either.
  appendFileSync(homepage("nav.css"), ".x { color: #7fdcff; }\n");
  assert.match(check().text, /nav\.css:\d+ "#7fdcff"/);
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
  // "#bcbcba" is one old gray in the console.
  const parts = homepage("console-parts.tsx");
  const source = readFileSync(parts, "utf8");
  assert.equal(source.split("#bcbcba").length, 2);
  writeFileSync(parts, source.replace("#bcbcba", "#858585"));
  writeFileSync(homepage("marker.tsx"), component("bg-[#bcbcba]", "i"));
  assert.match(check().text, /old-styles\.json is out of date.*--shrink/);
  check("--shrink");
  assert.ok(check().passed, "Moving an old style must pass.");

  // Another use of it is new.
  appendFileSync(homepage("marker.tsx"), component("bg-[#bcbcba]", "b"));
  assert.match(check().text, /marker\.tsx:2 "#bcbcba"/);
  // Writing it into the list by hand doesn't help.
  const path = join(root, "scripts/old-styles.json");
  const list = JSON.parse(readFileSync(path, "utf8"));
  list["app/homepage/marker.tsx"]["color #bcbcba"] = 2;
  writeFileSync(path, JSON.stringify(list));
  assert.match(check().text, /The list only gets shorter/);

  // Removing a use retires its allowance without editing a shared count.
  writeFileSync(homepage("marker.tsx"), component("bg-[#858585]"));
  check("--shrink");
  assert.ok(check().passed);
  appendFileSync(homepage("marker.tsx"), component("bg-[#bcbcba]"));
  assert.match(check().text, /marker\.tsx:2 "#bcbcba"/);
});

test("public routes use shared headings, classes and stylesheets", () => {
  const folder = join(root, "app/(public)/scores");
  mkdirSync(folder);
  writeFileSync(
    join(folder, "page.tsx"),
    "import './scores.css';\n" + component("text-[3.3rem] font-bold", "h1"),
  );
  const { text } = check();
  assert.match(text, /owner’s approval.*DESIGN\.md/);
  for (const rule of ["P1", "T2", "T3", "L1"])
    assert.match(text, new RegExp("page\\.tsx:\\d+ .*" + rule + ":"));
});

test("styles in helpers, components and stylesheets follow the same rules", () => {
  const samples = [
    ["T3", "tsx", "<p style={{ fontWeight: 700 }} />"],
    ["T3", "css", ".x { font-weight: 900; }"],
    ["T1", "css", ".x { font-family: Georgia }"],
    ["C2", "tsx", component("text-[red]")],
    ["C2", "tsx", '<p style={{ color: "tomato" }} />'],
    ["C2", "tsx", '<p style={{ border: "1px solid tomato" }} />'],
    ["C2", "css", ".x { text-shadow: 0 1px 2px tomato; }"],
    ["C2", "css", ".x { filter: drop-shadow(0 1px 2px tomato); }"],
    ["C2", "css", ".x { color: tomato; }"],
    ["S2", "tsx", component("shadow")],
    ["S2", "ts", 'export const card = "flex shadow p-4";'],
    ["S2", "tsx", '<p className={clsx("flex shadow", active)} />'],
    ["S2", "tsx", '<p className={clsx(active, "p-4 shadow")} />'],
    ["S2", "tsx", component("drop-shadow-xl")],
    ["S2", "tsx", component("inset-shadow-sm")],
    ["T2", "tsx", component("text-[14pt]")],
    ["T3", "ts", 'export const title = "font-bold";'],
  ] as const;
  samples.forEach(([, ext, source], i) =>
    writeFileSync(homepage(`case-${i}.${ext}`), source),
  );
  const { text } = check();
  for (const [i, [rule, ext, source]] of samples.entries())
    assert.match(
      text,
      new RegExp(`case-${i}\\.${ext}:1 .*${rule}[:,]`),
      source,
    );
});

test("two independent cleanups can merge without editing a shared count", () => {
  for (const [file, color] of [
    ["console-dialog.tsx", "#5a5a5a"],
    ["console-parts.tsx", "#bcbcba"],
  ] as const) {
    const path = homepage(file);
    const text = readFileSync(path, "utf8");
    assert(text.includes(color));
    writeFileSync(path, text.replace(color, "#858585"));
  }
  check("--shrink");
  const result = check();
  assert.ok(result.passed, result.text);
});

test("two files can retire the same color independently", () => {
  const path = join(root, "scripts/old-styles.json");
  const list = JSON.parse(readFileSync(path, "utf8"));
  const key = "color #123456";
  const files = ["first.tsx", "second.tsx"] as const;
  for (const file of files) {
    writeFileSync(homepage(file), component("text-[#123456]"));
    list[`app/homepage/${file}`] = { [key]: 1 };
  }
  list.$remaining[key] = 2;
  writeFileSync(path, JSON.stringify(list));
  assert.ok(check("--shrink").passed);

  // Each branch removes one file entry and writes the same total of one.
  writeFileSync(homepage(files[0]), component("text-[#858585]"));
  assert.ok(check("--shrink").passed);
  const merged = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(merged.$remaining[key], 1);
  writeFileSync(homepage(files[1]), component("text-[#858585]"));
  delete merged[`app/homepage/${files[1]}`];
  writeFileSync(path, JSON.stringify(merged));
  assert.ok(check().passed);
  writeFileSync(homepage(files[0]), component("text-[#123456]"));
  assert.match(check().text, /first\.tsx:1 "#123456"/);
  assert.equal(check("--shrink").passed, false);
});

test("a cleanup leaves no allowance for a different style", () => {
  const path = join(root, "scripts/old-styles.json");
  const parts = homepage("console-parts.tsx");
  writeFileSync(
    parts,
    readFileSync(parts, "utf8").replace("#bcbcba", "#858585"),
  );
  assert.ok(check("--shrink").passed);
  writeFileSync(homepage("extra.tsx"), component("text-[#123456]"));
  const list = JSON.parse(readFileSync(path, "utf8"));
  list["app/homepage/extra.tsx"] = { "color #123456": 1 };
  writeFileSync(path, JSON.stringify(list));
  assert.match(check().text, /The list only gets shorter/);
  assert.equal(check("--shrink").passed, false);
});

test("ordinary words and removing a shadow pass", () => {
  writeFileSync(
    homepage("sample.tsx"),
    '<p style={{ boxShadow: "none" }}>The button lost its shadow on phones.</p>',
  );
  writeFileSync(
    homepage("metadata.ts"),
    'export const status = { color: "success", title: "The shadow run", font: "small" };',
  );
  appendFileSync(homepage("landing.css"), "\n.sample { box-shadow: none; }");
  const result = check();
  assert.ok(result.passed, result.text);
});

test("font shorthand, named colors in borders and gradients, and decorations fail", () => {
  writeFileSync(
    homepage("mix.css"),
    ".one { border: 1px solid tomato; }\n.two { background: linear-gradient(red, blue); }\n.three { font: 700 14px Georgia; }",
  );
  writeFileSync(
    homepage("mix.tsx"),
    '<p style={{ font: "700 14px Georgia" }} />\n' +
      component("decoration-[red]"),
  );
  const { text } = check();
  for (const [file, line, rule] of [
    ["css", 1, "C2"],
    ["css", 2, "C2"],
    ["css", 3, "T1"],
    ["tsx", 1, "T1"],
    ["tsx", 2, "C2"],
  ])
    assert.match(text, new RegExp(`mix\\.${file}:${line} .*${rule}`));
});

test("only the dialog's folder can style the dialog", () => {
  const page = join(root, "web/workspace.css");
  const before = readFileSync(page, "utf8");
  const start = before.split("\n").length;
  const styled = [
    ".dialog-body { background: none; }",
    "#activity .dialog-heading { border: 0; }",
    ".lux-dialog:has(#activity) { max-width: none; }",
    "#activity { max-height: none; }",
    "#activity > div { border: 0; }",
    "#activity h2 { color: inherit; }",
    "#activity :is(h2, p) { color: inherit; }",
    "#activity .arc-button { opacity: 1; }",
    "#activity .control-tooltip { display: none; }",
    "#activity .control-tooltip > button { opacity: 1; }",
    "#activity .arc-button > svg { opacity: 1; }",
    "#activity .lux-icon { opacity: 1; }",
    "#activity button[type=button] { opacity: 1; }",
    "#activity [type='button'] { opacity: 1; }",
    '#activity [aria-label^="Close"]:hover { opacity: 1; }',
    "#activity .arc-button[type=button] { opacity: 1; }",
    "#activity [data-side] > svg[aria-hidden] { opacity: 1; }",
    "#activity :is(.note, [type=button]) { opacity: 1; }",
    "#activity :is(.note > p, div > button[type=button]) { opacity: 1; }",
    '#activity [aria-label="Close (x)"] { opacity: 1; }',
    '#activity button[title="a, b"] { opacity: 1; }',
    '[id="activity"] button { opacity: 1; }',
    "main [role=dialog] { border: 0; }",
    "main { .dialog-footer { gap: 0; } }",
    "@media (width < 600px) { .dialog-close { opacity: 1; } }",
    ".note, .control-tooltip:has(> .dialog-close) { --close: 0; }",
    // An old override does not make room for another property.
    "#editor .dialog-body { opacity: 1; }",
  ];
  writeFileSync(page, before + styled.join("\n"));
  const { passed, text } = check();
  assert.equal(passed, false);
  styled.forEach((rule, index) =>
    assert.match(
      text,
      new RegExp(
        `workspace\\.css:${start + index} ".*" is not an approved dialog style\\. D7: `,
      ),
      rule,
    ),
  );

  writeFileSync(
    page,
    `${before}
/* .dialog-body { background: none; } */
#activity .note { color: inherit; }
#activity .note > p { color: inherit; }
#activity button:not(.dialog-close) { opacity: 1; }
#activity .arc-button:not(.dialog-close) { opacity: 1; }
#activity .note .arc-button { opacity: 1; }
#activity button[type=button]:not(.dialog-close) { opacity: 1; }
#activity .note [type=button] { opacity: 1; }
#activity .note[data-open] { opacity: 1; }
#activity :is(.note > p, .note [type=button]) { opacity: 1; }
#activity :is(.note, .hint)[title] { opacity: 1; }
main button[type=button] { opacity: 1; }
.dialog-bodyguard { opacity: 1; }
`,
  );
  appendFileSync(
    join(root, "web/dialog/dialog.css"),
    ".dialog-body { background: none; }\n",
  );
  const inside = check();
  assert.ok(inside.passed, inside.text);
});

test("only the dialog's folder can use the dialog's classes", () => {
  const sample = join(root, "web/sample.tsx");
  for (const name of ["lux-dialog", "dialog-body", "dialog-close"]) {
    writeFileSync(sample, component(`note ${name}`, "div"));
    assert.match(
      check().text,
      new RegExp(`sample\\.tsx:1 ${name}: use DialogFrame from web/dialog/`),
    );
  }
  writeFileSync(sample, component("note", "div"));
  const { passed, text } = check();
  assert.ok(passed, text);
});

test("the list of components in the guide follows their folders", () => {
  const guide = join(root, "DESIGN.md");
  assert.match(readFileSync(guide, "utf8"), /\[`DialogFrame`\]/);
  mkdirSync(join(root, "web/note"));
  writeFileSync(
    join(root, "web/note/note.tsx"),
    `/** A short note\n * under a title. */\n${component("note")}`,
  );
  writeFileSync(join(root, "web/note/note.example.tsx"), "");
  assert.match(check().text, /DESIGN\.md: the list of components is out/);
  const written = check("--components");
  assert.ok(written.passed, written.text);
  assert.match(
    readFileSync(guide, "utf8"),
    /\| \[`Sample`\]\(web\/note\/note\.tsx\) +\| A short note under a title\. +\|/,
  );
  assert.ok(check().passed);
});

test("a new class of the dialog is its own as soon as it exists", () => {
  const styles = join(root, "web/dialog/dialog.css");
  const code = join(root, "web/dialog/dialog.tsx");
  const page = join(root, "web/workspace.css");
  // One has the dialog's name, and dialog.tsx draws the other.
  appendFileSync(
    styles,
    ".dialog-note { opacity: 1; }\n.dialog-body .aside-note { opacity: 1; }\n.dialog-body .guest { opacity: 1; }\n",
  );
  writeFileSync(
    code,
    readFileSync(code, "utf8").replace(
      'className="dialog-footer"',
      'className="dialog-footer aside-note dialog-unstyled"',
    ),
  );
  // A window can show something that has a class of its own.
  appendFileSync(page, ".guest { opacity: 1; }\n");
  writeFileSync(
    join(root, "web/sample.tsx"),
    component("guest", "div").replace("Text", "An aside-note here"),
  );
  const own = check();
  assert.ok(own.passed, own.text);

  appendFileSync(
    page,
    ".dialog-note { top: 0; }\n.aside-note { top: 0; }\n.dialog-unstyled { top: 0; }\n",
  );
  writeFileSync(join(root, "web/sample.tsx"), component("aside-note", "div"));
  const { text } = check();
  assert.match(text, /"\.dialog-note top" is not an approved dialog style/);
  assert.match(text, /"\.dialog-unstyled top" is not an approved dialog style/);
  assert.match(text, /"\.aside-note top" is not an approved dialog style/);
  assert.match(text, /sample\.tsx:1 aside-note: use DialogFrame/);
});
