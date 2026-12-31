// A shared component has one folder: web/dialog holds dialog.tsx, its styles in
// dialog.css and a working dialog.example.tsx. scripts/check-design.mjs uses
// this to keep the dialog's styles in that folder, and the list of components
// in DESIGN.md the same as the folders:
//   node scripts/check-design.mjs --components
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

export const DIALOG = "web/dialog/";
const GUIDE = "DESIGN.md";
const START = "<!-- components: written by scripts/check-design.mjs -->";
const END = "<!-- /components -->";

/** The classes that only the dialog's own folder may use. */
export const DIALOG_CLASS =
  "(?:lux-dialog|dialog-(?:frame|heading|title-with-icon|close|body|footer))(?![\\w-])";
const DIALOG_PART = new RegExp(
  `\\.${DIALOG_CLASS}|\\[role\\s*=\\s*["']?dialog\\b|\\[class[^\\]]*dialog`,
);

const NOT = /:not\((?:[^()]|\([^()]*\))*\)/g;
// What a selector can call a part of the dialog without its own class: any
// element, a tag, such as h2 or :is(h2, p), or a class of the shared controls
// that the close button is made of.
const TAG = "(?:h2|p|div|span|button|svg|path)";
const SHARED =
  "\\.(?:arc-(?:button|ghost|square)|control-tooltip|lux-icon)(?![\\w-])";
const BARE = new RegExp(
  `^(?:${TAG}|\\*|:(?:is|where)\\([^)]*(?:(?<![\\w.#-])${TAG}\\b|${SHARED})[^)]*\\))?(?:${SHARED})*(?::(?!is|where)[\\w-]+(?:\\([^)]*\\))?)*$`,
);

export function files(root, directory, pattern) {
  return readdirSync(join(root, directory), {
    recursive: true,
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile() && pattern.test(entry.name))
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort();
}

/** The windows of the dashboard, by the id they give DialogFrame. */
export function windowIds(root) {
  return ["web", "app"].flatMap((directory) =>
    files(root, directory, /\.tsx$/).flatMap((file) =>
      [
        ...readFileSync(join(root, file), "utf8").matchAll(
          /<(?:DialogFrame|SettingsSurface)\s[^>]*?\bid="([\w-]+)"/g,
        ),
      ].map((match) => match[1]),
    ),
  );
}

/** Split a selector list at its own commas, not at those inside :is(). */
export function selectors(list) {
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

/** Each rule with its whole selectors, also when it is nested in another. */
function* rules(source) {
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, (text) => text.replace(/[^\n]/g, " "))
    .replace(/"[^"\n]*"|'[^'\n]*'/g, (text) => text.replace(/[{};]/g, " "));
  const open = [{ list: [""], body: "" }];
  let text = "";
  for (let index = 0; index < code.length; index++) {
    const character = code[index];
    if (character === "{") {
      const outer = open.at(-1);
      const own = text.trim().replace(/\s+/g, " ");
      open.push({
        index: index - text.trimStart().length,
        body: "",
        list: own.startsWith("@")
          ? outer.list
          : outer.list.flatMap((parent) =>
              selectors(own).map((part) =>
                !parent
                  ? part
                  : part.includes("&")
                    ? part.replaceAll("&", parent)
                    : `${parent} ${part}`,
              ),
            ),
      });
      text = "";
    } else if (character === "}") {
      const rule = open.pop();
      yield { ...rule, body: rule.body + text };
      text = "";
    } else if (character === ";") {
      open.at(-1).body += `${text};`;
      text = "";
    } else text += character;
  }
}

// A selector styles the dialog when it names one of its parts. The id of a
// window is on its frame, so the id alone, what is directly inside it, and an
// element with no class of its own between it and the id reach its parts too.
// A settings page shows the same content without a window, under other classes.
function stylesDialog(selector, windows) {
  const reached = selector.replace(NOT, "");
  if (DIALOG_PART.test(reached)) return true;
  const steps = reached.split(/\s*([\s>+~])\s*(?![^([]*[)\]])/);
  const isWindow = (step) =>
    !/\.(?:connected-panel|settings-surface)\b/.test(step) &&
    windows.some((id) =>
      new RegExp(`#${id}(?![\\w-])|\\[id=["']?${id}["']?\\]`).test(step),
    );
  const subject = steps.at(-1);
  if (isWindow(subject)) return true;
  if (steps.at(-2) === ">" && isWindow(steps.at(-3))) return true;
  if (/:not\([^)]*\.dialog-close/.test(selector) || !BARE.test(subject))
    return false;
  const holder = steps
    .slice(0, -1)
    .findLast(
      (step) =>
        /[.#[]|^(?:form|ul|ol|dl|table|label)\b/.test(step) &&
        !(step && BARE.test(step)),
    );
  return !!holder && isWindow(holder);
}

/** Every property that a stylesheet outside the folder sets on the dialog. */
export function* dialogStyles(source, windows) {
  for (const { list, body, index } of rules(source))
    for (const selector of list)
      if (stylesDialog(selector, windows))
        for (const [, property] of body.matchAll(/(?:^|;)\s*([\w-]+)\s*:/g))
          yield {
            kind: "dialog style",
            value: `${selector} ${property}`,
            index,
          };
}

// The words before a component say what it is for.
const COMPONENT =
  /\/\*\*\s*((?:(?!\*\/)[\s\S])+?)\s*\*\/\s*export (?:default )?(?:function|const) ([A-Z]\w*)/g;

/** The table of components, one row for each export of each folder. */
function componentTable(root) {
  const rows = files(root, "web", /\.example\.tsx$/).flatMap((example) => {
    const folder = dirname(example);
    const file = join(folder, `${basename(folder)}.tsx`);
    const source = readFileSync(join(root, file), "utf8");
    return [...source.matchAll(COMPONENT)].map(([, words, name]) => [
      `[\`${name}\`](${file})`,
      words.replace(/\s*\n\s*\*\s*/g, " "),
      `[\`/design?screen=${basename(folder)}\`](${example})`,
    ]);
  });
  const table = [["Component", "For", "Example"], ...rows];
  const widths = [0, 1, 2].map((column) =>
    Math.max(...table.map((row) => row[column].length)),
  );
  const line = (cells, fill = " ") =>
    `| ${cells.map((cell, column) => cell.padEnd(widths[column], fill)).join(" | ")} |`;
  return [
    line(table[0]),
    line(["", "", ""], "-"),
    ...rows.map((row) => line(row)),
  ].join("\n");
}

/** Whether the list in DESIGN.md is out of date. With `write`, update it. */
export function componentProblems(root, write = false) {
  const path = join(root, GUIDE);
  const guide = readFileSync(path, "utf8");
  const from = guide.indexOf(START);
  const to = guide.indexOf(END);
  if (from < 0 || to < from)
    return [`${GUIDE} needs the lines "${START}" and "${END}".`];
  const next = `${guide.slice(0, from)}${START}\n\n${componentTable(root)}\n\n${guide.slice(to)}`;
  if (next === guide) return [];
  if (write) {
    writeFileSync(path, next);
    return [];
  }
  return [
    `${GUIDE}: the list of components is out of date. Run: node scripts/check-design.mjs --components`,
  ];
}
