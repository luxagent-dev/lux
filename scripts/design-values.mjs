// The values DESIGN.md approves, checked in source. scripts/check-design.mjs
// runs this inside `bun run lint`.
//
// scripts/old-styles.json lists every older use of another value, by file and
// count. A new use fails. So does an entry that is no longer needed, so the
// list only gets shorter:
//   node scripts/check-design.mjs --shrink
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { transformStyleAttribute } from "lightningcss";
import {
  DIALOG,
  dialogStyles,
  files,
  windowIds,
} from "./component-folders.mjs";

const LIST = "scripts/old-styles.json";
const HOMEPAGE = /^app\/homepage\//;
// Pictures made of code. Their colors belong to the drawing.
const DRAWINGS = new Set([
  "app/homepage/code-background.tsx",
  "app/homepage/code-gl.ts",
  "app/homepage/black-hole-gl.ts",
  "app/homepage/marks.tsx",
]);
// The only files that style their own page headings. Others use SectionHeading,
// or HEADING from reading/prose.tsx on a page people read.
const HEADINGS = new Set([
  "app/homepage/blog/post-list.tsx",
  "app/homepage/blog/post-page.tsx",
  "app/homepage/footer.tsx",
  "app/homepage/hero.tsx",
  "app/homepage/ui.tsx",
  "app/homepage/reading/prose.tsx",
  "app/homepage/reading/reading-page.tsx",
]);

// The values in DESIGN.md. Change the guide and this list together.
const APPROVED = {
  color: [
    "currentcolor",
    "transparent",
    "inherit",
    "none",
    "white",
    "black",
    "#040404",
    "#0a0a0a",
    "#111",
    "#141414",
    "#171717",
    "#262626",
    "#1b1b1b",
    "#1d1d1d",
    "#1f1f1f",
    "#fff",
    "#f3efe6",
    "#f4f4f2",
    "#ededeb",
    "#c4c4c2",
    "#a4a4a2",
    "#949494",
    "#858585",
    "#4cb862",
    "#f0565f",
    "#ab7df8",
    "#e08f35",
    "#5fb4e3",
    "#edc26b",
  ],
  size: [
    "calc(62.6 * var(--u))",
    // the footer, which sets them in footer.css
    "var(--name)",
    "var(--title)",
    "var(--link)",
    "var(--note)",
    "2.625rem",
    "3.75rem",
    "2.375rem",
    "3rem",
    "3.5rem",
    "2rem",
    "2.25rem",
    "2.5rem",
    "1.875rem",
    "1.625rem",
    "1.25rem",
    "1.125rem",
    "1.0625rem",
    "1rem",
    "0.9375rem",
    "max(0.9375rem,12px)",
    "max(0.9375rem,13px)",
    "max(0.875rem,12px)",
    "max(0.8125rem,12px)",
    "max(0.8125rem,13px)",
    "max(0.75rem,12px)",
    "16px",
    "1em",
    "0.95em",
    "inherit",
  ],
  radius: [
    "1.25rem",
    "0.75rem",
    "0.625rem",
    "0.5rem",
    "0.4375rem",
    "0.375rem",
    "0.25rem",
    "50%",
    "0",
    "inherit",
  ],
  shadow: [
    "none",
    "0_0.75rem_2rem_rgb(0_0_0/0.45)",
    "0_1.5rem_4rem_rgb(0_0_0/0.6)",
    "0_0_2.5rem_rgb(243_239_230/0.18)",
    "0 2.5rem 5rem -1rem rgb(0 0 0/0.75)",
  ],
  weight: ["400", "450", "500", "650", "normal", "inherit"],
  font: [
    "var(--font-sans)",
    "var(--font-serif)",
    "var(--font-ui)",
    "inherit",
    "InstrumentSans.woff2",
    "Inter.woff2",
    "LuxDisplay.woff2",
  ],
};

// Values that DESIGN.md gives to one part only. Any other file that uses them fails.
const ONLY = {
  // what text shows in until its font loads. Nobody sees these letters
  "app/homepage/landing.css": {
    font: ["sans fallback", "display fallback", "ui fallback"],
  },
  // the top bar
  "app/homepage/nav.css": {
    color: ["#ececea", "#b4b4b2", "#f2f2f0", "rgb(4 4 4/0.86)"],
    size: ["1.375rem", "max(1rem,16px)", "min(1rem,5vw)"],
    radius: ["1px"],
  },
  // the two lines at the end of the homepage, and their arrow
  "app/homepage/footer.css": {
    color: ["#7d7a74", "#f2eee6", "#ffa729"],
    size: ["var(--line)"],
  },
  // the title and the cards of the blog
  "app/homepage/blog/post-list.tsx": {
    size: ["40px", "32px", "24px"],
    radius: ["4px"],
  },
  // a post, and the replays in it
  "app/homepage/blog/post-page.tsx": { size: ["40px", "32px", "26px", "14px"] },
  "app/homepage/blog/contents.tsx": { size: ["14px"], radius: ["4px"] },
  "app/homepage/blog/replay.tsx": { size: ["14px"], radius: ["4px"] },
  // the code beside a bug and its fix, from 1024px
  "app/homepage/features.css": { size: ["12px"] },
};

const HELP = {
  color:
    "C2, C3, C4: use a color from DESIGN.md, such as text-ink, text-[#858585], bg-card, or text-danger.",
  font: "T1: use serif, font-sans, or font-ui.",
  size: "T2: use a size from the table in DESIGN.md. Anything under 0.9375rem needs a floor, such as text-[max(0.875rem,12px)].",
  weight:
    "T3: use font-normal, font-medium, or font-[650]. Only the links of the footer have 450.",
  radius:
    "S1: use a corner from the table in DESIGN.md, such as rounded-[1.25rem] for a card.",
  shadow:
    "S2: use a 1px edge, border-line-strong. Shadows are for menus and dialogs.",
  palette:
    "C2: a page must not have its own colors. Use the .landing classes on a public page, or the tokens in web/style.css in the dashboard.",
  frame:
    "L1: build public pages from Section, SectionHeading, and Container in app/homepage/ui.tsx, not a separate stylesheet or the old page frame.",
  heading:
    "P1: use SectionHeading from app/homepage/ui.tsx, or Prose on a page people read.",
  "dialog style":
    "D7: only web/dialog/dialog.css styles a window. Style what is inside it by its own class, or add the look to DialogFrame.",
};

const HUES =
  "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
// Colors such as rgb(0 0 0 / calc(var(--light) * 0.5)), brackets and all.
const NESTED = "(?:[^()]|\\((?:[^()]|\\([^()]*\\))*\\))*";
const FUNCTIONS = `(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\\(${NESTED}\\)`;

/** One spelling for each value: lower case, six digits, no spaces to compare. */
const spell = (value) =>
  value
    .toLowerCase()
    .replace(/^["'`]|["'`]$/g, "")
    .replace(/_/g, " ")
    .replace(/\s*([,/])\s*/g, "$1")
    .trim()
    .replace(/#([0-9a-f])([0-9a-f])([0-9a-f])(?![0-9a-f])/g, "#$1$1$2$2$3$3");

function* matches(source, pattern, kind) {
  for (const match of source.matchAll(pattern))
    yield { kind, value: spell(match[1] ?? match[0]), index: match.index };
}

// Ask the CSS parser whether a word is a color. A status like "success"
// and a border keyword like "solid" are not colors.
const words = new Map();
function namedColor(word) {
  if (!words.has(word)) {
    let known = false;
    transformStyleAttribute({
      code: Buffer.from("color:" + word),
      visitor: {
        Color() {
          known = true;
        },
      },
    });
    words.set(word, known);
  }
  return words.get(word);
}

function* colors(source, pattern) {
  for (const use of matches(source, pattern, "color"))
    if (namedColor(use.value)) yield use;
}

// Check each part of a shorthand against the same values as the long forms.
function* font(value, index) {
  const parts = value
    .trim()
    .match(
      /^(?:(\d+|normal|bold)\s+)?([\d.]+[a-z%]+|(?:max|min|clamp|calc|var)\([^()]*\))(?:\s*\/\s*\S+)?\s+(.+)$/i,
    );
  if (!parts) {
    yield { kind: "font", value: spell(value), index };
    return;
  }
  if (parts[1]) yield { kind: "weight", value: spell(parts[1]), index };
  yield { kind: "size", value: spell(parts[2]), index };
  yield { kind: "font", value: spell(parts[3]), index };
}

/** Styles in a page, its components or a shared class string. */
function* classes(source) {
  // A color in a class, a prop, or a style. "Pull request #131" is not one.
  yield* matches(source, /\[[^\]\s]*?(#[0-9a-f]{3,8})\b/gi, "color");
  for (const found of matches(source, /["'`](#[0-9a-f]{3,8})["'`]/gi, "color"))
    if (
      !/^#\d{4,5}$/.test(found.value) &&
      !/["'`]#\d{3}["'`]/.test(source.slice(found.index, found.index + 6))
    )
      yield found;
  yield* matches(
    source.replace(/shadow-\[[^\]]+\]/g, (shadow) => " ".repeat(shadow.length)),
    new RegExp(FUNCTIONS, "g"),
    "color",
  );
  yield* matches(
    source,
    new RegExp(`(?<![\\w-])[a-z]+-(?:${HUES})-\\d{2,3}\\b`, "g"),
    "color",
  );
  yield* matches(
    source,
    /(?<![\w-])text-\[((?![^\]]*#)[^\]]*\d(?:[a-zA-Z]+|%)[^\]]*)\]/g,
    "size",
  );
  yield* matches(
    source,
    /(?<![\w-])text-(?:xs|sm|base|lg|[2-9]?xl)\b/g,
    "size",
  );
  yield* colors(
    source,
    /(?<![\w-])(?:text|decoration|border|bg|fill|stroke|ring|outline|from|via|to)-\[([a-z]+)\]/gi,
  );
  yield* colors(
    source,
    /\b(?:color|backgroundColor|background|borderColor|fill|stroke):\s*["'`]([a-z]+)["'`]/gi,
  );
  for (const match of source.matchAll(/\bborder:\s*["'`]([^"'`]+)["'`]/g))
    for (const use of colors(match[1], /(?<![\w#-])[a-z]+(?![\w-])/gi))
      yield { ...use, index: match.index };
  for (const match of source.matchAll(/\bfont:\s*["'`]([^"'`]+)["'`]/g))
    if (!/^(?:(?:xx?-)?(?:small|large)|medium)$/.test(match[1]))
      yield* font(match[1], match.index);
  yield* matches(source, /\bfontWeight:\s*["'`]?([\w.-]+)/g, "weight");
  yield* matches(source, /\bfontSize:\s*([^,}\n]+)/g, "size");
  yield* matches(
    source,
    /(?<![\w-])rounded(?:-[trblse]{1,2})?-\[([^\]]+)\]/g,
    "radius",
  );
  yield* matches(
    source,
    /(?<![\w-])rounded(?:-[trblse]{1,2})?-(?:xs|sm|md|lg|[2-4]?xl)\b/g,
    "radius",
  );
  yield* matches(source, /\bborderRadius:\s*([^,}\n]+)/g, "radius");
  yield* matches(
    source,
    /(?<![\w-])(?:drop-|inset-)?shadow-\[([^\]]+)\]/g,
    "shadow",
  );
  yield* matches(
    source,
    /(?<![\w-])(?:(?:drop-|inset-)?shadow-(?:2xs|xs|sm|md|lg|xl|2xl)|(?:drop-|inset-)shadow)(?![\w-])/g,
    "shadow",
  );
  // Bare "shadow" is also an ordinary word. Look for it in class strings.
  for (const literal of source.matchAll(/["'`]([^"'\n`]*)["'`]/g)) {
    const before = source.slice(
      Math.max(0, literal.index - 256),
      literal.index,
    );
    if (
      !/(?:className\s*=\s*\{?|(?<!\btitle):|\b(?:const|let|var)\s+\w+\s*=)\s*$/.test(
        before,
      ) &&
      !/\bclsx\s*\([^;)]*$/.test(before) &&
      literal[1] !== "shadow"
    )
      continue;
    for (const use of matches(
      literal[1],
      /(?:^|[\s:])(shadow)(?=\s|$)/g,
      "shadow",
    ))
      yield { ...use, index: literal.index + 1 + use.index };
  }
  yield* matches(
    source,
    /\bboxShadow:\s*("[^"]*"|'[^']*'|[^},\n]+)/g,
    "shadow",
  );
  yield* matches(source, /(?<![\w-])font-\[((?!\d)[^\]]+)\]/g, "font");
  yield* matches(source, /\bfontFamily:\s*([^,}\n]+)/g, "font");
  yield* matches(source, /next\/font\/google/g, "font");
  yield* matches(
    source,
    /(?<![\w-])font-(?:thin|extralight|light|semibold|bold|extrabold|black)\b/g,
    "weight",
  );
  yield* matches(source, /(?<![\w-])font-\[(\d+)\]/g, "weight");
}

/** Declarations in a homepage stylesheet, including the last one without a semicolon. */
function* declarations(source) {
  for (const match of source.matchAll(/([\w-]+)\s*:\s*([^;{}]+)(?:;|(?=}))/g)) {
    const [, property, value] = match;
    const at = (kind, found) => ({
      kind,
      value: spell(found.replace(/\s+/g, " ")),
      index: match.index,
    });
    if (
      /^(?:color|background(?:-image)?|.*-color|border(?:-\w+)?|outline|fill|stroke|text-decoration|text-shadow|filter)$/.test(
        property,
      )
    )
      for (const use of colors(value, /(?<![\w#-])[a-z]+(?![\w-])/gi))
        yield at("color", use.value);
    if (property === "font") yield* font(value, match.index);
    else if (property === "font-weight") yield at("weight", value);
    else if (property === "font-family") yield at("font", value);
    else if (property === "font-size") yield at("size", value);
    else if (/^border-.*radius$/.test(property)) yield at("radius", value);
    else if (property === "box-shadow") yield at("shadow", value);
    else
      for (const [color] of value.matchAll(
        new RegExp(`#[0-9a-f]{3,8}\\b|${FUNCTIONS}`, "gi"),
      ))
        yield at("color", color);
  }
}

const blankComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\/|(?<![:"'`\w])\/\/.*$/gm, (comment) =>
    comment.replace(/[^\n]/g, " "),
  );

function* usesIn(file, text) {
  const source = blankComments(text);
  if (/\.(woff2?|ttf|otf)$/.test(file))
    yield {
      kind: "font",
      value: file.split("/").at(-1).toLowerCase(),
      index: 0,
    };
  else if (/\.tsx?$/.test(file)) {
    if (!DRAWINGS.has(file)) yield* classes(source);
    if (!HEADINGS.has(file))
      yield* matches(
        source,
        /<h[12](?=[\s>])(?![^>]*className=\{HEADING\})/g,
        "heading",
      );
    for (const match of source.matchAll(
      /(?:from|import)\s+["']([^"']*?(?:\.css|\/site-frame(?:\.tsx)?))["']/g,
    )) {
      const path = match[1];
      if (
        /(?:^|\/)(?:web\/(?:workspace|style)|homepage\/landing)\.css$/.test(
          path,
        ) ||
        (HOMEPAGE.test(file) && path === "./landing.css")
      )
        continue;
      yield {
        kind: "frame",
        value: spell(path.split("/").at(-1)),
        index: match.index,
      };
    }
  } else if (HOMEPAGE.test(file) && file.endsWith(".css")) {
    yield* declarations(source);
  } else if (file.endsWith(".module.css")) {
    const first = source.slice(0, source.indexOf("}"));
    yield* matches(
      first,
      new RegExp(`#[0-9a-f]{3,8}\\b|${FUNCTIONS}`, "gi"),
      "palette",
    );
  }
}

// A cleanup retires only that value. Independent removals no longer
// update a shared counter, and a move between files spends no allowance.
function remaining(list) {
  const counts = new Map();
  for (const uses of Object.values(list))
    for (const [key, count] of Object.entries(uses))
      counts.set(key, (counts.get(key) ?? 0) + count);
  return Object.fromEntries([...counts].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Every use of a value that DESIGN.md doesn't approve, by file and value. */
function unapproved(root) {
  const keys = (approved) =>
    Object.entries(approved).flatMap(([kind, values]) =>
      values.map((value) => `${kind} ${spell(value)}`),
    );
  const allowed = new Set(keys(APPROVED));
  const windows = windowIds(root);
  const checked = [
    ...files(root, "app", /\.(tsx?|css|woff2?|ttf|otf)$/),
    ...files(root, "web", /\.css$/),
  ].filter((file) => !file.startsWith(DIALOG));
  return checked.flatMap((file) => {
    const source = readFileSync(join(root, file), "utf8");
    const uses = new Map();
    const own = new Set(keys(ONLY[file] ?? {}));
    const found = file.startsWith("app/") ? [...usesIn(file, source)] : [];
    if (file.endsWith(".css")) found.push(...dialogStyles(source, windows));
    for (const use of found) {
      const key = `${use.kind} ${use.value}`;
      if (!allowed.has(key) && !own.has(key))
        uses.set(key, [...(uses.get(key) ?? []), use]);
    }
    return [...uses]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, found]) => ({ file, key, found, source }));
  });
}

export function checkValues(root, shrink = false) {
  const { $remaining, ...old } = JSON.parse(
    readFileSync(join(root, LIST), "utf8"),
  );
  const uses = unapproved(root);
  // Uses that left a file. The same value may move to another file, so
  // splitting a component is not a new style.
  const freed = {};
  for (const [file, values] of Object.entries(old))
    for (const [key, count] of Object.entries(values)) {
      const now = uses.find((use) => use.file === file && use.key === key);
      const gone = count - (now?.found.length ?? 0);
      if (gone > 0) freed[key] = (freed[key] ?? 0) + gone;
    }
  const problems = [];
  const kept = {};
  for (const { file, key, found, source } of uses) {
    const before = old[file]?.[key] ?? 0;
    const added = Math.max(0, found.length - before);
    const moved = Math.min(added, freed[key] ?? 0);
    if (moved) freed[key] -= moved;
    if (found.length - added + moved)
      (kept[file] ??= {})[key] = found.length - added + moved;
    if (added === moved) continue;
    const { index, kind, value } = found.at(-1);
    const line = source.slice(0, index).split("\n").length;
    problems.push(
      `${file}:${line} "${value}" is not an approved ${kind}. ${HELP[kind]}`,
    );
  }
  const next = remaining(kept);
  for (const [key, count] of Object.entries(next))
    if (count > ($remaining[key] ?? 0))
      problems.push(
        `${LIST} adds "${key}". The list only gets shorter. Use an approved value.`,
      );
  if (shrink && !problems.length)
    writeFileSync(
      join(root, LIST),
      `${JSON.stringify({ $remaining: next, ...kept }, null, 2)}\n`,
    );
  // Separate removals can leave a high total after a merge. Only file
  // entries grant uses, and the next shrink recomputes the totals.
  else if (!shrink && JSON.stringify(old) !== JSON.stringify(kept))
    problems.push(
      `${LIST} is out of date, because an old style moved or is gone. Run: node scripts/check-design.mjs --shrink`,
    );
  return problems;
}
