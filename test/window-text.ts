import assert from "node:assert/strict";
import type { Page } from "playwright";

// The window's padding is the only space above and below what it shows, help
// has one size, and field labels one weight. The space runs to the first and
// last line or control people see, so a margin inside an item counts too.
export async function evenText(page: Page, id: string) {
  const { above, below, help, labels, controls, notices } = await page.evaluate(
    (id) => {
      const body = document.querySelector(`#${id} .dialog-body`)!;
      const inside = body.getBoundingClientRect();
      const own = getComputedStyle(body);
      let top = Infinity;
      let bottom = -Infinity;
      const reach = (from: number, to: number) => {
        top = Math.min(top, from);
        bottom = Math.max(bottom, to);
      };
      const visit = (parent: Element) => {
        for (const node of parent.childNodes) {
          if (node instanceof Text && node.data.trim()) {
            const text = document.createRange();
            text.selectNodeContents(node);
            const line = parseFloat(getComputedStyle(parent).lineHeight);
            for (const box of text.getClientRects()) {
              const middle = (box.top + box.bottom) / 2;
              const half = (line || box.height) / 2;
              reach(middle - half, middle + half);
            }
          } else if (
            node instanceof HTMLElement ||
            node instanceof SVGElement
          ) {
            const box = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            if (
              !node.checkVisibility({ visibilityProperty: true }) ||
              (style.position === "absolute" && box.width < 3)
            )
              continue;
            const drawn =
              parseFloat(style.borderTopWidth) > 0 ||
              !["rgba(0, 0, 0, 0)", own.backgroundColor].includes(
                style.backgroundColor,
              ) ||
              node.matches("button, input, select, textarea, img, svg");
            if (drawn && box.height) reach(box.top, box.bottom);
            if (!node.matches("svg")) visit(node);
          }
        }
      };
      visit(body);
      const styles = (selector: string) =>
        [...body.querySelectorAll(selector)]
          .filter((item) => item.checkVisibility())
          .map((item) => getComputedStyle(item));
      return {
        above: top - inside.top + body.scrollTop - parseFloat(own.paddingTop),
        below:
          inside.top +
          body.scrollHeight -
          body.scrollTop -
          bottom -
          parseFloat(own.paddingBottom),
        help: styles(".hint, .leading-snug.text-kumo-subtle").map(
          (text) => `${text.fontSize} ${text.color}`,
        ),
        labels: styles(
          "label:not(:has([type=checkbox], [type=radio], [role=switch])), legend",
        ).map((label) => label.fontWeight),
        controls: styles("label :is(input, select)").map(
          (control) => control.fontWeight,
        ),
        notices: styles("p.leading-snug, .leading-snug > p").map(
          (text) => text.marginBottom,
        ),
      };
    },
    id,
  );
  assert.ok(Math.abs(above) < 2, `${id}: ${above}px more above`);
  assert.ok(Math.abs(below) < 2, `${id}: ${below}px more below`);
  assert.ok(new Set(help).size <= 1, `${id}: ${help.join(", ")}`);
  assert.ok(
    help.every((text) => text.startsWith("12px ")),
    help[0],
  );
  assert.ok(
    labels.every((weight) => weight === "500"),
    `${id}: ${labels.join(", ")}`,
  );
  assert.ok(
    controls.every((weight) => weight === "400"),
    `${id}: ${controls.join(", ")} in a field`,
  );
  assert.ok(
    notices.every((margin) => margin === "0px"),
    `${id}: ${notices.join(", ")} under a notice`,
  );
}

// The space between two items, in whole pixels.
export async function spaceBetween(page: Page, above: string, below: string) {
  return page.evaluate(
    ([above, below]) =>
      Math.round(
        document.querySelector(below!)!.getBoundingClientRect().top -
          document.querySelector(above!)!.getBoundingClientRect().bottom,
      ),
    [above, below],
  );
}

// Some windows need a stopped run or a saved test to open. These are the
// items such windows start and end with, in a window of their own.
export async function evenShapes(page: Page) {
  const notice = `<div class="flex gap-3 bg-kumo-info-tint px-4 py-3"><div class="leading-snug"><p>Only $1.00 is left.</p></div></div>`;
  const shapes: [string, string][] = [
    ["text", `<p>First.</p><p>Last.</p>`],
    [
      "nested text",
      `<div><label class="model-choice">First</label></div><div><p>Last.</p></div>`,
    ],
    [
      "a panel of fields",
      `<form class="options-panel"><div>Test name</div><p>Saved.</p></form>`,
    ],
    ["an empty list", `<p>Ready.</p><div class="preflight-list"></div>`],
    ["a notice", `${notice}<p>Balance</p>`],
    [
      "field labels",
      `<label class="model-choice">Model <select></select></label>
       <label class="review-speed">Speed <select></select></label>
       <fieldset class="setup-section"><legend>API tokens</legend></fieldset>
       <label for="contract-file">OpenAPI file</label>
       <input id="contract-file" type="file">`,
    ],
    [
      "more allowance",
      `<form id="continue-run-form"><div>Minutes</div><p>Cost so far.</p><div>End</div></form>`,
    ],
  ];
  for (const [name, items] of shapes) {
    await page.evaluate((items) => {
      const window = document.createElement("div");
      window.className = "lux-dialog";
      window.style.cssText = "position: fixed; inset: 0; z-index: 99";
      window.innerHTML = `<div class="dialog-frame" id="shape"><div class="dialog-body">${items}</div></div>`;
      document.body.append(window);
    }, items);
    try {
      await evenText(page, "shape");
      if (name === "more allowance")
        for (const [above, below] of [
          ["div:first-child", "p"],
          ["p", "div:last-child"],
        ])
          assert.equal(
            await spaceBetween(
              page,
              `#shape form > ${above}`,
              `#shape form > ${below}`,
            ),
            16,
          );
    } catch (cause) {
      throw new Error(`A window with ${name}`, { cause });
    } finally {
      await page.evaluate(() =>
        document.getElementById("shape")!.parentElement!.remove(),
      );
    }
  }
}
