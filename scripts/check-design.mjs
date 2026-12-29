// Enforce the Lux design system in source. The tokens live in the :root block
// of web/style.css; brand pages declare theirs in the first rule of their CSS
// module. Everything else must use those tokens and the shared components.
// design-values.mjs checks the values and page parts that DESIGN.md approves.
// Rendered checks (contrast, sizes, both themes) run in test/design-system-browser.ts.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { checkValues } from "./design-values.mjs";

const shrink = process.argv.includes("--shrink");
// Tests check a copy of the source in another folder.
const root = resolve(
  process.argv.slice(2).find((value) => !value.startsWith("--")) ??
    new URL("..", import.meta.url).pathname,
);
const TOKEN_FILE = "web/style.css";
// Only these files may import an icon package.
const ICON_MODULE = "web/icons.tsx";
// Only these files may render native form controls without a reason.
const COMPONENT_MODULE = "web/ui.tsx";
// The homepage has its own controls, icons, and Tailwind classes, so
// design-values.mjs checks it against DESIGN.md instead. landing.css scopes
// every rule to that page, and test/homepage-browser.ts checks that none of
// them reach another one.
const OWN_DESIGN = /^app\/homepage\//;
// Illustrations and charts, not icons, may draw their own SVG.
const ILLUSTRATIONS = new Set([
  "web/admin-overview.tsx",
  "web/activity.tsx",
  "web/run-log-timeline.tsx",
]);
const ICON_PACKAGES =
  /from\s+["'](@phosphor-icons\/|@primer\/octicons|@hugeicons\/|lucide|react-icons|@heroicons|nucleo)/;
const COLOR =
  /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|light-dark)\(|(?<![-\w])(?:white|black|Canvas|CanvasText|GrayText)(?![-\w])/i;

function files(directory, pattern) {
  return readdirSync(join(root, directory), {
    recursive: true,
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile() && pattern.test(entry.name))
    .map((entry) => relative(root, join(entry.parentPath, entry.name)));
}

// The windows of the dashboard, by the id they give DialogFrame.
const WINDOWS = files("web", /\.tsx$/).flatMap((file) =>
  [
    ...readFileSync(join(root, file), "utf8").matchAll(
      /<(?:DialogFrame|SettingsSurface)\s[^>]*?\bid="([\w-]+)"/g,
    ),
  ].map((match) => match[1]),
);
// Two windows draw their own heading: search has only its field, and the
// Settings sheet on phones closes with a word.
const OWN_HEADING =
  /^<Dialog className="(?:palette|mobile-settings-dialog)">|^<Dialog\.Close\s+aria-label="Close Settings"/;
const SIZE =
  /(?:^|[\s;])(?:(?:min-|max-)?(?:width|height|inline-size|block-size)|padding(?:-[a-z-]+)?|border-radius)\s*:/;

// Split a selector list at its own commas, not at those inside :is().
function selectors(list) {
  let depth = 0;
  const parts = [""];
  for (const character of list) {
    if (character === "(") depth++;
    if (character === ")") depth--;
    if (character === "," && !depth) parts.push("");
    else parts[parts.length - 1] += character;
  }
  return parts.map((part) => part.trim());
}

// A rule for every button of a window once made its close button a 44px
// square on phones, and 28 by 44px in two others.
function sizesCloseButton(selector) {
  if (!/(?:^|[\s>+~])button(?::[\w-]+(?:\([^)]*\))?)*$/.test(selector))
    return false;
  if (/:not\([^)]*\.dialog-close/.test(selector)) return false;
  // It sits in its own wrapper, never right under the heading.
  if (/>\s*button[^\s>+~]*$/.test(selector)) return false;
  // The nearest class or id must be the window or its heading. Any other part
  // of a window, such as its body or a row of tabs, never holds the button.
  // .control-tooltip is the button's own wrapper.
  const holder = selector
    .split(/[\s>+~]+(?![^(]*\))/)
    .slice(0, -1)
    .findLast(
      (part) =>
        /[.#]|^form\b/.test(part) && !part.startsWith(".control-tooltip"),
    );
  return (
    !!holder &&
    (/\.(?:lux-dialog|dialog-frame|dialog-heading)\b/.test(holder) ||
      WINDOWS.some((id) => new RegExp(`#${id}(?![\\w-])`).test(holder)))
  );
}

const problems = [];
function report(file, source, index, message) {
  const line = source.slice(0, index).split("\n").length;
  problems.push(`${file}:${line} ${message}`);
}

// Each length in a spacing value must be a token, 0, auto, a percentage,
// a -1px border overlap, or token arithmetic.
function spacingProblem(value) {
  const rest = value
    .replace(/var\(--[\w-]+\)/g, "")
    .replace(/env\([\w-]+\)/g, "")
    .replace(/calc\(|\)/g, "")
    .replace(/-1px/g, "");
  return /\d+(?:\.\d+)?(?:px|rem|em)\b/.test(rest);
}

// Monospace is for code, commands, and identifiers, not labels or chrome.
const MONO_SELECTOR = /(^|[\s>+~(])(pre|code|kbd|samp)\b|\.scope\b/;

function checkDeclaration(property, value, selector) {
  if (property.startsWith("--")) return null;
  // Labels are sentence case. Only a first letter may be raised.
  if (
    property === "text-transform" &&
    /uppercase|capitalize/.test(value) &&
    !selector.endsWith("::first-letter")
  )
    return "text-transform: write labels in sentence case; do not transform case.";
  // Positive tracking is the eyebrow-label look; tightening headings is fine.
  if (
    property === "letter-spacing" &&
    !/^(-[\d.]+[a-z]*|0|normal|inherit)$/.test(value)
  )
    return "letter-spacing: do not add tracking to labels.";
  if (
    property === "font-family" &&
    value === "var(--font-mono)" &&
    !selector.split(",").every((part) => MONO_SELECTOR.test(part.trim()))
  )
    return "font-family: use var(--font-mono) only for pre, code, kbd, samp, or .scope.";
  if (COLOR.test(value))
    return `${property}: use a color token from ${TOKEN_FILE} :root.`;
  if (
    property === "font-size" &&
    !/^(var\(--text-[\w-]+\)|inherit)$/.test(value)
  )
    return "font-size: use var(--text-*).";
  if (
    property === "font-weight" &&
    !/^(var\(--font-weight-[\w-]+\)|inherit)$/.test(value)
  )
    return "font-weight: use var(--font-weight-normal) or var(--font-weight-medium).";
  if (
    property === "font-family" &&
    !/^(var\(--font-[\w-]+\)|inherit)$/.test(value)
  )
    return "font-family: use var(--font-sans) or var(--font-mono).";
  if (
    /^border(-(top|bottom)-(left|right))?-radius$/.test(property) &&
    !/^((var\(--radius-[\w-]+\)|0|50%|inherit)\s*)+$/.test(value)
  )
    return `${property}: use var(--radius-*).`;
  if (
    /^(padding|margin|gap|row-gap|column-gap)(-[a-z-]+)?$/.test(property) &&
    spacingProblem(value)
  )
    return `${property}: use var(--space-*) on the 4px grid.`;
  return null;
}

function checkCss(file) {
  const source = readFileSync(join(root, file), "utf8");
  // Comments may mention values, and an import is not part of the selector
  // after it; blank them without moving line numbers.
  const code = source.replace(/\/\*[\s\S]*?\*\/|@import[^;]*;/g, (text) =>
    text.replace(/[^\n]/g, " "),
  );
  const module = file.endsWith(".module.css");
  let first = true;
  for (const rule of code.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    const selector = rule[1].trim();
    // A font file names itself here; everything else uses the token.
    if (selector === "@font-face") {
      first = false;
      continue;
    }
    const tokenRule = module
      ? first
      : file === TOKEN_FILE && selector === ":root";
    first = false;
    if (SIZE.test(rule[2]))
      for (const part of selectors(selector))
        if (sizesCloseButton(part))
          report(
            file,
            source,
            rule.index + rule[1].indexOf(part),
            `${part}: add :not(.dialog-close), so the close button of the window keeps its size.`,
          );
    const bodyStart = rule.index + rule[1].length + 1;
    for (const declaration of rule[2].matchAll(/([\w-]+)\s*:\s*([^;]+)/g)) {
      const property = declaration[1];
      const value = declaration[2]
        .replace(/\s+/g, " ")
        .replace(/\s*!important$/, "")
        .trim();
      const at = bodyStart + declaration.index;
      // A token that refers to itself is invalid, so its property disappears.
      if (property.startsWith("--") && value.includes(`var(${property})`)) {
        report(
          file,
          source,
          at,
          `${property}: a token cannot refer to itself.`,
        );
        continue;
      }
      if (property.startsWith("--") && !tokenRule && COLOR.test(value)) {
        report(
          file,
          source,
          at,
          `${property}: define raw colors only in ${module ? "the module's first rule" : `${TOKEN_FILE} :root`}.`,
        );
        continue;
      }
      const problem = checkDeclaration(property, value, selector);
      if (problem) report(file, source, at, problem);
    }
  }
}

function checkTsx(file) {
  const source = readFileSync(join(root, file), "utf8");
  if (file !== ICON_MODULE)
    for (const match of source.matchAll(new RegExp(ICON_PACKAGES, "g")))
      report(file, source, match.index, `Import icons from ${ICON_MODULE}.`);
  if (file !== ICON_MODULE && !ILLUSTRATIONS.has(file))
    for (const match of source.matchAll(/<svg\b/g))
      report(
        file,
        source,
        match.index,
        `Add icons to ${ICON_MODULE}; do not draw SVG icons.`,
      );
  if (file === COMPONENT_MODULE) return;
  for (const match of source.matchAll(
    /["\s](dialog-heading|dialog-close)["\s]|<\w+\s(?:[^<]*?\s)?role="(dialog)"/g,
  ))
    report(
      file,
      source,
      match.index,
      `${match[1] ?? match[2]}: use DialogFrame from web/ui.tsx, which has the title and the close button.`,
    );
  const kumo =
    /import\s*\{([^}]*)\}\s*from\s+"@cloudflare\/kumo(?:\/components\/dialog)?"/;
  const renamed = kumo.exec(source)?.[1].match(/\bDialog\s+as\s+\w+/);
  if (renamed)
    report(
      file,
      source,
      source.indexOf(renamed[0]),
      `${renamed[0]}: import Dialog by its own name, so this check can find it.`,
    );
  if (kumo.test(source))
    for (const match of source.matchAll(/<Dialog(?:\.Close)?(?=[\s>])/g))
      if (!OWN_HEADING.test(source.slice(match.index)))
        report(
          file,
          source,
          match.index,
          `${match[0]}: use DialogFrame from web/ui.tsx, which has the title and the close button.`,
        );
  for (const match of source.matchAll(
    /<(button|input|select|textarea)\b([^>]*)/g,
  )) {
    if (match[1] === "input" && /type="hidden"/.test(match[2])) continue;
    const before = source.slice(Math.max(0, match.index - 200), match.index);
    // A Kumo render prop supplies the element Kumo styles.
    if (/render=\{\s*$/.test(before)) continue;
    const previousLine = before.split("\n").at(-2) ?? "";
    if (/design-system: native \w+: \S/.test(previousLine)) continue;
    report(
      file,
      source,
      match.index,
      `<${match[1]}>: use Kumo or web/ui.tsx (NativeSelect, FilterTabs). For a deliberate native control, add "design-system: native ${match[1]}: <reason>" on the line above.`,
    );
  }
  for (const match of source.matchAll(/style=\{\{([^}]*)\}\}/g))
    if (
      /\b(color|background\w*|font\w*|padding\w*|gap|border\w*|boxShadow|textTransform|letterSpacing)\s*:/.test(
        match[1],
      )
    )
      report(
        file,
        source,
        match.index,
        "Inline styles may set only dynamic geometry; use a class and tokens.",
      );
}

for (const file of [...files("web", /\.css$/), ...files("app", /\.css$/)])
  if (!OWN_DESIGN.test(file)) checkCss(file);
for (const file of [...files("web", /\.tsx$/), ...files("app", /\.tsx$/)])
  if (!OWN_DESIGN.test(file)) checkTsx(file);

const values = checkValues(root, shrink);
problems.push(...values);

if (problems.length) {
  console.error(problems.join("\n"));
  if (values.length)
    console.error(
      "For a new value, get the owner’s approval, then add it to DESIGN.md and scripts/design-values.mjs.",
    );
  console.error(`\n${problems.length} design-system problems.`);
  process.exit(1);
}
