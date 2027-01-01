// Failures: the search field gets a box or a colored focus (DESIGN.md D5); its
// types get a box, or one is cut off on a phone; the filter button leaves the
// right edge; the switches of the design gallery lose the gallery's own style
// or change size when the page starts.
import assert from "node:assert/strict";
import type { Locator, Page } from "playwright";

/** Colors in RGB, however the stylesheet wrote them. */
const look = (target: Locator) =>
  target.evaluate((element) => {
    const context = document.createElement("canvas").getContext("2d", {
      willReadFrequently: true,
    })!;
    const rgba = (color: string) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data];
    };
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    return {
      color: rgba(style.color),
      background: rgba(style.backgroundColor),
      borders: [
        style.borderTopWidth,
        style.borderRightWidth,
        style.borderLeftWidth,
      ],
      borderColor: rgba(style.borderBottomColor),
      radius: style.borderTopLeftRadius,
      left: box.left,
      right: box.right,
      height: box.height,
    };
  });
const neutral = (color: number[], what: string) =>
  assert(
    Math.max(...color.slice(0, 3)) - Math.min(...color.slice(0, 3)) <= 12,
    `${what} must be neutral, not ${color.join(", ")}`,
  );

/** The search page with the field focused, before anyone types. */
export async function checkSearchLook(page: Page) {
  const top = page.locator(".search-page .search-page-top");
  const input = top.getByRole("searchbox", { name: "Search this workspace" });
  await input.waitFor();
  await input.focus();
  const field = await look(input.locator(".."));
  assert.deepEqual(
    [field.borders, field.radius, field.background[3]],
    [["0px", "0px", "0px"], "0px", 0],
    "The search field is one line without a box",
  );
  neutral(field.borderColor, "The line under the search field");
  neutral(
    (await look(input.locator("..").locator("> svg"))).color,
    "The search icon",
  );

  const types = top.getByRole("group", { name: "Show" });
  const row = await look(types);
  assert.deepEqual(
    [row.borders, row.background[3]],
    [["0px", "0px", "0px"], 0],
    "The types have no box around them",
  );
  neutral(
    (await look(types.getByRole("button", { pressed: true }))).color,
    "The chosen type",
  );
  const last = await look(types.getByRole("button").last());
  assert(
    last.right <= row.right + 1,
    `The last type ends at ${last.right}, outside its row, which ends at ${row.right}`,
  );
  const filter = await look(
    top.getByRole("button", { name: "Filter", exact: true }),
  );
  assert(
    field.right - filter.right <= 16,
    `The filter button ends at ${filter.right}, far from the edge at ${field.right}`,
  );
}

/** The two switches at the top of the design gallery. */
export async function checkGalleryLook(page: Page) {
  for (const name of ["Preview theme", "Preview size"]) {
    const group = page.getByRole("group", { name, exact: true });
    await group.locator("button:enabled").first().waitFor();
    assert(
      await group.evaluate((element) => element.matches(".design-segmented")),
      `${name} must have the gallery's own style`,
    );
    const chosen = await look(group.getByRole("button", { pressed: true }));
    neutral(chosen.color, `The choice of ${name}`);
    const { height } = await look(group);
    assert(height <= 36, `${name} is ${height}px high, not one short row`);
  }
}
