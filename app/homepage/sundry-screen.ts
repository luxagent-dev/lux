import type { Stage } from "./ascii-gl.ts";

/**
 * The Sundry shop as a grid of characters, laid out for the space around the headline.
 * Every element is given a box and picks what fits in it, so words and frames are always whole.
 *
 * Four bytes per cell, the last one unused:
 *   character, strength,
 *   the breakable part it belongs to (5 bits), double size (1 bit) and which quarter (2 bits).
 */

export const GLYPHS = Array.from({ length: 95 }, (_, i) =>
  String.fromCharCode(32 + i),
).join("");
export const code = (ch: string) => ch.charCodeAt(0) - 32;

export type Px = { x: number; y: number; w: number; h: number };
type Cells = { r: number; c: number; w: number; h: number };
/** The two lines behind a bug. Only the bad one changes. `why` says in a few words what is wrong with it. */
export type Snippet = {
  why: string;
  lines: [string, string];
  bad: 0 | 1;
  good: string;
};
/**
 * Something that breaks. The steps are pictures of the same cells, from broken to fixed; boxes says what
 * to put the outline around at each step. With two steps the characters are replaced one after another,
 * with more the steps are played like a film.
 *
 * A bug also has code: the outline opens into `lens`, a window on the lines that cause it.
 * Pay has no steps. It is pressed, and what it charged comes up in two rows of its own.
 */
export type Site = Cells & {
  id: string;
  problem: string;
  steps: Uint8Array[];
  boxes: Cells[];
  /** where the note goes; "end" is above, in line with the right side; "side" is to the left, or above where there is no room */
  note: "up" | "end" | "down" | "side";
  slide?: Slide;
  code?: Snippet;
  lens?: Px;
  /** left as it should be: there is no room to show what is wrong with it */
  idle?: boolean;
};
/**
 * Text that has to stay centered although its length changes. Everything in these cells moves sideways,
 * by `from` cells while broken and `to` cells once fixed, so it can end between two columns.
 */
export type Slide = Cells & { from: number; to: number };
export type Screen = { data: Uint8Array; sites: Site[]; cell: Cell };
/** A character of code, in CSS pixels. */
export type Cell = { w: number; h: number };

export const MAX_SITES = 6;
/** The two rows of charges are parts of their own, after two for each site. */
export const CHARGES = [MAX_SITES * 2 + 1, MAX_SITES * 2 + 2];
/** Space around the code in its window. */
export const PAD = { x: 13, y: 11 };
/** Share of the hero, from the bottom, over which everything fades into the page. */
export const FADE = 0.25;

type Product = { name: string; price: string; art: string[] };
const BAG = [" .=====. ", " |xxxxx| ", " |X   X| ", " '#####' "];
const TIN = ["  .---.  ", " |=====| ", " |xX#Xx| ", " '-----' "];
const MUG = [" .-----. ", " |x###X|)", " |x###X|)", " '-----' "];
const CONE = [" \\=====/ ", "  \\xXx/  ", "  .|_|.  ", "  '---'  "];
const MORE: Product[] = [
  { name: "House blend", price: "$18", art: BAG },
  { name: "Pour-over set", price: "$42", art: CONE },
  { name: "Dark roast", price: "$19", art: BAG },
  { name: "Enamel mug", price: "$14", art: MUG },
  { name: "Travel tin", price: "$22", art: TIN },
  { name: "Decaf", price: "$17", art: BAG },
  { name: "Cold brew", price: "$24", art: TIN },
];

/** The bug behind the total, and the one behind Pay. Each version of the shop has one of them, with a real cause and a real fix. */
const TOTALS: Snippet[] = [
  // the cart stores `quantity`, so `qty` is undefined
  {
    why: "qty does not exist",
    lines: [
      "cart.push({ id, price, quantity });",
      "total += item.price * item.qty;",
    ],
    bad: 1,
    good: "total += item.price * item.quantity;",
  },
  // + binds tighter than ??, so 80 + undefined is NaN before the 0 is looked at
  {
    why: "Free delivery has no fee",
    lines: ["const fee = fees[delivery];", "total = subtotal + fee ?? 0;"],
    bad: 1,
    good: "total = subtotal + (fee ?? 0);",
  },
];
const PAYMENTS: Snippet[] = [
  // the function runs again on every retry, and a new key makes it a new payment
  {
    why: "Each retry pays again",
    lines: [
      "await retry(() => payments.charge(order,",
      "  { idempotencyKey: randomUUID() }));",
    ],
    bad: 1,
    good: "  { idempotencyKey: order.id }));",
  },
  // a button in a form submits it, so one press runs pay twice
  {
    why: "Click and submit both pay",
    lines: [
      "<form onSubmit={pay}>",
      "  <button onClick={pay}>Pay $80</button>",
    ],
    bad: 1,
    good: '  <button type="submit">Pay $80</button>',
  },
];
const longest = (all: Snippet[]) =>
  Math.max(...all.flatMap((o) => [...o.lines, o.good]).map((l) => l.length));
const MESSAGES = [
  {
    bad: ["Something went wrong.", "Something went wrong"],
    good: ["Filter grind is sold out.", "Filter is sold out."],
  },
  {
    bad: ["Error: OUT_OF_STOCK"],
    good: ["Filter grind is back on Monday.", "Filter is sold out."],
  },
];

const clamp = (v: number) => Math.min(1, Math.max(0, v));

/** A block in a column. Lower `rank` is kept longer when there is little room. */
type Block = { rank: number; h: number; draw: (r: number) => void };

/** Each version of the shop has the same layout and puts other products forward. */
export function compose(s: Stage, version = 0): Screen {
  /** Lux can only pay an order that adds up, so a version with a wrong total leaves Pay alone. */
  const pays = version % 2 === 0;
  const turn = (all: Snippet[]) => all[(version >> 1) % all.length];
  const shelf = MORE.map((_, i) => MORE[(i + version * 3) % MORE.length]);
  const { cols, cw, ch } = s;
  // only rows and columns that are fully on screen
  const rows = Math.floor(s.h / ch);
  const size = cols * s.rows * 4;
  let data = new Uint8Array(size);
  /** the breakable part being drawn, if any */
  let part = 0;
  const sites: Site[] = [];
  /** What a window of code has to open from, and how many characters it needs. */
  const lenses = new Map<Site, { from: Cells; cols: number }>();

  const put = (r: number, c: number, k: string, a: number, quarter = -1) => {
    if (r < 0 || c < 0 || r >= rows || c >= cols || k === " ") return;
    data.set(
      [
        code(k),
        Math.round(clamp(a) * 255),
        part | (quarter < 0 ? 0 : 32 | (quarter << 6)),
        0,
      ],
      (r * cols + c) * 4,
    );
  };
  /** Text at twice the size: each character takes two columns and two rows. */
  const large = (r: number, c: number, str: string, a = 1) =>
    Array.from(str).forEach((k, i) => {
      for (let q = 0; q < 4; q++)
        put(r + (q >> 1), c + i * 2 + (q & 1), k, a, q);
    });
  const clear = (r: number, c: number, w: number, h: number) => {
    if (w < 1) return;
    for (let y = r; y < r + h; y++)
      data.fill(0, (y * cols + c) * 4, (y * cols + c + w) * 4);
  };
  /** Draws each step apart from the rest and keeps the cells of the given box. */
  const site = (
    id: string,
    problem: string,
    at: Cells,
    draws: (() => void)[],
    boxes: Cells[],
    note: Site["note"] = "up",
    slide?: Slide,
  ) => {
    if (
      sites.length >= MAX_SITES ||
      at.w < 1 ||
      at.h < 1 ||
      at.c < 0 ||
      at.r < 0 ||
      at.c + at.w > cols ||
      at.r + at.h > s.rows
    )
      return null;
    const keep = data;
    const steps = draws.map((draw) => {
      data = new Uint8Array(size);
      draw();
      const out = new Uint8Array(at.w * at.h * 4);
      for (let r = 0; r < at.h; r++) {
        const from = ((at.r + r) * cols + at.c) * 4;
        out.set(data.subarray(from, from + at.w * 4), r * at.w * 4);
      }
      return out;
    });
    data = keep;
    const made: Site = { ...at, id, problem, steps, boxes, note, slide };
    sites.push(made);
    return made;
  };
  /** Draws something as the broken part itself: only that takes color. */
  const marked = (draw: () => void) => {
    part = sites.length + 1;
    draw();
    part = 0;
  };
  const text = (r: number, c: number, str: string, a = 0.9) =>
    Array.from(str).forEach((k, i) => put(r, c + i, k, a));
  const right = (r: number, end: number, str: string, a = 0.9) =>
    text(r, end - str.length, str, a);
  /** The longest version that fits, or nothing. */
  const fit = (w: number, ...options: string[]) =>
    options.find((o) => o.length <= w) ?? "";
  const rule = (r: number, c: number, w: number, a = 0.3) => {
    for (let i = 0; i < w; i++) put(r, c + i, "-", a);
  };
  const box = (r: number, c: number, w: number, h: number, a = 0.45) => {
    if (w < 2 || h < 2) return;
    for (const y of [r, r + h - 1]) {
      rule(y, c, w, a);
      put(y, c, "+", a);
      put(y, c + w - 1, "+", a);
    }
    for (let y = r + 1; y < r + h - 1; y++) {
      put(y, c, "|", a);
      put(y, c + w - 1, "|", a);
    }
  };
  const field = (r: number, c: number, w: number, value: string) => {
    box(r, c, w, 3);
    text(r + 1, c + 2, value, 0.9);
  };
  /** Keeps the most important blocks that fit, shares out what is left, and draws them in order. */
  const column = (r0: number, r1: number, blocks: Block[], maxGap = 2) => {
    const room = r1 - r0 + 1;
    const kept = new Set<Block>();
    let used = -1;
    for (const b of [...blocks].sort((x, y) => x.rank - y.rank)) {
      if (used + b.h + 1 > room) break;
      kept.add(b);
      used += b.h + 1;
    }
    const list = blocks.filter((b) => kept.has(b));
    let spare = room - used;
    let r = r0;
    list.forEach((b, i) => {
      b.draw(r);
      const more = Math.min(
        maxGap - 1,
        Math.ceil(spare / Math.max(1, list.length - 1 - i)),
      );
      spare -= more;
      r += b.h + 1 + more;
    });
  };

  /** A coffee bag with a folded top and a label. */
  const bag = (r0: number, c0: number, w: number, h: number) => {
    let bw = Math.min(Math.round(h * 1.2), w - 2);
    if ((w - bw) % 2) bw--;
    const c1 = c0 + (w - bw) / 2;
    const ramp = ".:-=+xX#%@";
    const lt = Math.round(h * 0.4);
    const lh = h >= 14 ? 5 : 3;
    const lw = Math.max(10, bw - 6 - (bw % 2));
    const li = Math.floor((bw - lw) / 2);
    for (let r = 0; r < h; r++)
      for (let c = 0; c < bw; c++) {
        const R = r0 + r;
        const C = c1 + c;
        const x = c / (bw - 1);
        if (r === 0) {
          if (c > 0 && c < bw - 1) put(R, C, "=", 0.95);
        } else if (r === 1) {
          if (c > 0 && c < bw - 1)
            put(R, C, c === 1 || c === bw - 2 ? "|" : ":", 0.6);
        } else if (r === 2)
          put(R, C, c === 0 || c === bw - 1 ? "o" : "=", 0.95);
        else if (r === h - 1)
          put(R, C, c === 0 || c === bw - 1 ? "'" : "=", 0.8);
        else if (r >= lt && r < lt + lh && c >= li && c < li + lw) continue;
        else {
          const v =
            0.24 +
            0.72 *
              Math.cos(Math.min(1.5, Math.abs(x - 0.36) * 2.1)) *
              (0.75 + (0.25 * r) / h) -
            (x > 0.84 ? 0.12 : 0);
          put(
            R,
            C,
            ramp[Math.min(9, Math.max(1, Math.floor(v * 10)))]!,
            0.35 + 0.6 * clamp(v),
          );
        }
      }
    const mid = (r: number, str: string, a: number) =>
      text(r, c1 + Math.floor((bw - str.length) / 2), str, a);
    if (lh === 5) {
      mid(r0 + lt + 1, "SUNDRY", 1);
      mid(r0 + lt + 3, fit(lw - 2, "Roasted here", "Coffee"), 0.55);
    } else mid(r0 + lt + 1, "SUNDRY", 1);
  };

  const NAME = "Roaster's collection";
  const naming = (c: number, w: number): Block =>
    w >= 26
      ? {
          rank: 1,
          h: 1,
          draw: (r) => (text(r, c, NAME, 1), right(r, c + w, "$80", 1)),
        }
      : {
          rank: 1,
          h: 2,
          draw: (r) => (
            text(r, c, fit(w, NAME, "Collection"), 1),
            text(r + 1, c, "$80", 0.85)
          ),
        };
  const adding = (c: number, w: number): Block => {
    const k = w >= 26 ? 2 : 1;
    const h = k + 2;
    return {
      rank: 0,
      h,
      draw: (r) => {
        box(r, c, w, h, 0.7);
        (k > 1 ? large : text)(
          r + 1,
          c + Math.round((w - 11 * k) / 2),
          "Add to cart",
          0.75,
        );
      },
    };
  };
  /** What the shop says when the grind is not there. Free rows above it, for the note. */
  const message = (c: number, w: number, rank: number, free = 3): Block => {
    const { bad, good } = MESSAGES[version % MESSAGES.length]!;
    // a narrow panel has just enough room for the words
    const pad = w < 24 ? 1 : 2;
    const room = w - pad * 2;
    return {
      rank,
      h: 4 + free,
      draw: (r0) => {
        const at = { r: r0 + free, c, w, h: 4 };
        const draw =
          (...lines: string[]) =>
          () => {
            box(at.r, c, w, 4, 0.5);
            marked(() =>
              lines.forEach((l, i) => text(at.r + 1 + i, c + pad, l, 1)),
            );
          };
        site(
          "message",
          "Does not say what to do",
          at,
          [
            draw(fit(room, ...bad), "Please try again."),
            draw(
              fit(room, ...good),
              fit(
                room,
                "Choose Whole to get it Thursday.",
                "Choose Whole instead.",
                "Choose Whole.",
              ),
            ),
          ],
          [at, at],
        );
      },
    };
  };
  const grinding = (c: number, w: number, rank: number): Block => ({
    rank,
    h: 1,
    draw: (r) =>
      text(
        r,
        c,
        fit(
          w,
          "Grind   ( ) Whole  (x) Filter",
          "( ) Whole  (x) Filter",
          "(x) Filter",
        ),
        0.75,
      ),
  });
  const sizing = (c: number, w: number, rank: number): Block => ({
    rank,
    h: 1,
    draw: (r) =>
      text(
        r,
        c,
        fit(w, "Size    3 bags of 12 oz", "3 bags of 12 oz", "3 bags"),
        0.6,
      ),
  });
  const stars = (c: number, w: number, rank: number): Block => ({
    rank,
    h: 1,
    draw: (r) => text(r, c, fit(w, "****+  212 reviews", "****+"), 0.55),
  });

  const product = (r0: number, r1: number, c: number, w: number) => {
    const rest: Block[] = [
      naming(c, w),
      sizing(c, w, 4),
      grinding(c, w, 1),
      ...(w >= 22 ? [message(c, w, 0)] : []),
      adding(c, w),
    ];
    // the picture takes what the words leave
    const words = rest.reduce((n, b) => n + b.h + 1, 0);
    const tall = Math.min(24, Math.max(9, r1 - r0 - words - 1));
    column(
      r0,
      r1,
      [
        {
          rank: 6,
          h: 1,
          draw: (r) =>
            text(
              r,
              c,
              fit(w, "Shop / Coffee / Collections", "Shop / Coffee"),
              0.45,
            ),
        },
        {
          rank: 2,
          h: tall,
          draw: (r) => {
            box(r, c, w, tall, 0.34);
            bag(r + 1, c + 1, w - 2, tall - 2);
          },
        },
        ...rest,
      ],
      1,
    );
  };

  const heading = (c: number, w: number, str: string, note = ""): Block => ({
    rank: 3,
    h: 1,
    draw: (r) => {
      text(r, c, str, 1);
      if (note && str.length + note.length + 3 <= w)
        right(r, c + w, note, 0.45);
    },
  });
  const labelled = (
    rank: number,
    label: string,
    c: number,
    w: number,
    value: string,
  ): Block => ({
    rank,
    h: 4,
    draw: (r) => {
      text(r, c, label, 0.55);
      field(r + 1, c, w, value);
    },
  });
  const details = (c: number, w: number, long: boolean): Block[] => [
    heading(c, w, "Checkout", "Step 2 of 3"),
    labelled(6, "Email", c, w, fit(w - 5, "ana@fielding.co")),
    labelled(
      2,
      "Card number",
      c,
      w,
      fit(w - 4, "4242 4242 4242 4242", "4242 4242"),
    ),
    {
      rank: 7,
      h: 4,
      draw: (r) => {
        const w2 = Math.floor((w - 2) / 2);
        text(r, c, "Expires", 0.55);
        text(r, c + w - w2, "CVC", 0.55);
        field(r + 1, c, w2, "09/28");
        field(r + 1, c + w - w2, w2, "***");
      },
    },
    // only where the form has a column to itself
    ...(long
      ? [
          labelled(8, "Name", c, w, fit(w - 5, "Ana Fielding", "Ana")),
          labelled(
            9,
            "Address",
            c,
            w,
            fit(w - 5, "12 Mill Lane, Bristol", "12 Mill Lane"),
          ),
        ]
      : []),
  ];
  const items = (c: number, w: number, short: boolean): Block => ({
    rank: 4,
    h: short ? 1 : 3,
    draw: (r) => {
      text(r, c, fit(w - 6, NAME, "Collection"), 0.7);
      right(r, c + w, "$80", 0.9);
      if (short) return;
      text(r + 1, c, "Delivery", 0.6);
      right(r + 1, c + w, "Free", 0.8);
      text(r + 2, c, "Arrives", 0.6);
      right(r + 2, c + w, "Thursday", 0.8);
    },
  });
  const totalling = (c: number, w: number, free = 3): Block => ({
    rank: pays ? 1 : 0,
    h: 2 + free,
    draw: (r0) => {
      const at = { r: r0 + free, c, w, h: 2 };
      const draw = (v: string) => () => {
        large(at.r, c, "Total", 0.7);
        marked(() => large(at.r, c + w - v.length * 2, v, 1));
      };
      if (pays) {
        draw("$80")();
        // nothing is wrong with it, so it takes no color
        for (let i = 2; i < 2 * cols * 4; i += 4)
          data[at.r * cols * 4 + i]! &= 224;
        return;
      }
      const made = site(
        "total",
        "Total is not a number",
        at,
        [draw("$NaN"), draw("$80")],
        [at, at],
      );
      if (!made) return;
      made.code = turn(TOTALS);
      lenses.set(made, { from: at, cols: longest(TOTALS) });
    },
  });
  /**
   * The button, and one row for each time it charges the card: below it, or beside it where the drawing is flat.
   * Both rows are always in the grid. The shader shows them when they happen.
   */
  const paying = (
    c: number,
    w: number,
    free = 0,
    beside = 0,
    gap = 1,
  ): Block => ({
    rank: pays ? 0 : 1,
    h: free + 4 + (beside ? 0 : gap + 4),
    draw: (r0) => {
      const r = r0 + free;
      const button = { r, c, w: beside ? beside - 4 : w, h: 4 };
      const rows = beside
        ? { r, c: c + beside, w: w - beside, h: 4 }
        : { r: r + 4 + gap, c, w, h: 4 };
      if (
        sites.length >= MAX_SITES ||
        rows.r + rows.h > s.rows ||
        c < 0 ||
        c + w > cols
      )
        return;
      const x = c + Math.floor((button.w - 14) / 2);
      part = pays ? sites.length * 2 + 1 : 31;
      box(r, c, button.w, 4, 0.8);
      large(r + 1, x, "Pay $80", 1);
      part = 0;
      if (!pays) return;
      CHARGES.forEach((tag, i) => {
        part = tag;
        large(rows.r + i * 2, rows.c, "Charged", 0.8);
        large(rows.r + i * 2, rows.c + rows.w - 6, "$80", 1);
        part = 0;
      });
      const off = (button.w - 14) / 2 - Math.floor((button.w - 14) / 2);
      const first = { ...rows, h: 2 };
      const made: Site = {
        ...button,
        id: "pay",
        problem: "Charged twice",
        steps: [],
        // the button, both charges, one charge
        boxes: [button, rows, first],
        note: "side",
        slide: {
          r: r + 1,
          c: c + 1,
          w: button.w - 2,
          h: 2,
          from: off,
          to: off,
        },
        code: turn(PAYMENTS),
      };
      sites.push(made);
      lenses.set(made, { from: button, cols: longest(PAYMENTS) });
    },
  });
  const summary = (c: number, w: number, alone: boolean): Block[] => [
    ...(alone ? [heading(c, w, "Your order", "1 item")] : []),
    items(c, w, false),
    totalling(c, w),
    paying(c, w, 3),
  ];

  const card = (r: number, x: number, w: number, p: Product, a = 1) => {
    box(r, x, w, 6, 0.36 * a);
    p.art.forEach((l, y) =>
      Array.from(l).forEach((k, j) => put(r + 1 + y, x + 1 + j, k, 0.75 * a)),
    );
    text(r + 2, x + 12, p.name, 0.95 * a);
    text(r + 3, x + 12, p.price, 0.65 * a);
  };
  /** Name, picture and margins of the widest product. */
  const CARD = 27;
  /** A row of products, whole cards only. With `slip`, one of them has slid over its neighbor. */
  const cards = (
    r: number,
    c: number,
    w: number,
    from: number,
    slip = false,
  ) => {
    const n = Math.min(MORE.length - from, Math.floor((w + 2) / (CARD + 2)));
    if (n < 1) return;
    const each = Math.min(38, Math.floor((w + 2) / n) - 2);
    const step = n > 1 ? (w - each) / (n - 1) : 0;
    const place = (i: number) => Math.round(c + i * step);
    const moved =
      slip && n > 1 ? Math.floor((n - 1) / 2) + (n > 2 ? 0 : 1) : -1;
    const off = Math.max(1, moved);
    for (let i = 0; i < n; i++) {
      if (moved < 0 || (i !== off && i !== off - 1))
        card(r, place(i), each, shelf[from + i]!);
    }
    if (moved < 0) return;
    const left = place(off - 1);
    const far = 12 + place(off) - left - each;
    const at = { r, c: left, w: place(off) + each - left, h: 7 };
    // down and to the left, then back in steps
    const film = [...Array(9)].map((_, i) => ({
      x: place(off) - Math.round(far * (1 - i / 8) ** 1.6),
      y: r + (i < 5 ? 1 : 0),
    }));
    site(
      "card",
      "Cards overlap",
      at,
      film.map(({ x, y }) => () => {
        card(r, left, each, shelf[from + off - 1]!);
        marked(() => {
          clear(y, x, each, 6);
          card(y, x, each, shelf[from + off]!, 1.25);
        });
      }),
      film.map(({ x, y }) => ({ r: y, c: x, w: each, h: 6 })),
      "end",
    );
  };
  const also = (r: number, c: number, w: number) => {
    text(r, c, "You may also like", 0.9);
    right(r, c + w, "48 products", 0.5);
  };
  /** The first thing a customer reads, and the first thing that goes wrong. */
  const greeting = (r: number, c: number) => {
    const at = { r, c, w: 26, h: 2 };
    const draw = (name: string) => () => {
      large(r, c, "Hi,", 0.95);
      marked(() => large(r, c + 8, name, 1));
    };
    // right in the middle of the headline, whatever the columns are
    const to = (s.title.x + s.title.w / 2 - s.ox) / cw - 7 - c;
    site(
      "greeting",
      "Name is missing",
      at,
      [draw("undefined"), draw("Ana")],
      [at, { ...at, c: c + to, w: 14 }],
      "down",
      { ...at, from: 0, to },
    );
  };

  const t = Math.floor(s.title.y / ch);
  const end = Math.ceil((s.copy.y + s.copy.h) / ch);
  const top = Math.ceil(s.nav / ch) + (s.w >= 768 ? 2 : 0);
  const bottom = rows - 2;
  const side = Math.floor((s.title.x - s.ox) / cw);
  // panels beside the text need room for whole words, whatever the window claims to be
  const roomy = s.wide && side >= 26 && (t - top < 30 || side >= 45);
  if (cols < 40 || rows < 20) return { data, sites, cell: { w: 8, h: 17 } };

  if (roomy) {
    const tight = side < 34;
    const half = Math.min(cols / 2 - (tight ? 2 : 3), 126);
    const L = cols / 2 - half;
    const R = cols / 2 + half;
    const a = L + (tight ? 2 : 3);
    const e = R - (tight ? 2 : 3);
    const P = side - a - (tight ? 4 : 6);

    box(top, L, R - L, bottom - top + 1, 0.34);
    text(top + 2, a, "SUNDRY", 1);
    ["Coffee", "Brewing", "Shops", "Help"].reduce((c, str) => {
      text(top + 2, c, str, 0.7);
      return c + str.length + 4;
    }, a + 12);
    right(top + 2, e, "Cart (1)", 0.8);
    box(top + 1, e - 34, 22, 3, 0.28);
    text(top + 2, e - 32, "Search", 0.55);
    rule(top + 4, L + 1, R - L - 2, 0.28);

    // in the middle, above the headline: other products, clear of the panels on both sides
    const m0 = a + P + 5;
    const m1 = e - P - 5;
    if (t - top >= 11) greeting(top + 6, Math.round(cols / 2) - 13);
    if (t - top >= 21) cards(t - 10, m0, m1 - m0, 0, true);

    // more products along the bottom, two rows if there is room
    const low = bottom - end;
    const two = low >= 20;
    const tall = two ? 14 : 6;
    let floor = bottom - 2;
    if (low >= 10) {
      const r = bottom - 1 - tall;
      const lead = 2;
      also(r - lead, a, e - a);
      cards(r, a, e - a, 2);
      if (two) cards(r + 8, a, e - a, 0);
      if (low >= 12) rule(r - 4, L + 1, R - L - 2, 0.24);
      floor = r - lead - (low >= 12 ? 4 : 2);
    }

    // what matters stays above the fade
    floor = Math.min(floor, Math.floor(rows * (1 - FADE)) + 1);
    const r0 = top + 6;
    if (P >= 50) {
      // a list of shelves beside the product, and the order beside the form
      const f = 15;
      const shelves: Block[] = [
        { rank: 0, h: 1, draw: (r) => text(r, a, "Coffee", 1) },
        ...["All coffee", "Espresso", "Filter", "Decaf", "Samples"].map(
          (str, i) => ({
            rank: i + 1,
            h: 1,
            draw: (r: number) => text(r, a, str, i ? 0.6 : 0.9),
          }),
        ),
        { rank: 6, h: 1, draw: (r) => text(r, a, "Roast", 1) },
        ...["( ) Light", "(x) Medium", "( ) Dark"].map((str, i) => ({
          rank: i + 7,
          h: 1,
          draw: (r: number) => text(r, a, str, 0.7),
        })),
      ];
      column(r0, floor, shelves);
      product(r0, floor, a + f + 3, P - f - 3);
      const q = Math.max(22, Math.floor((P - 4) * 0.45));
      column(r0, floor, details(e - P, P - q - 4, true), 2);
      column(r0, floor, summary(e - q, q, true), 2);
    } else {
      product(r0, floor, a, P);
      column(
        r0,
        floor,
        [...details(e - P, P, false), ...summary(e - P, P, false)],
        2,
      );
    }
  } else {
    // around the text: the product above it, the checkout below it
    const W = Math.min(cols - (cols > 70 ? 6 : 2), 118);
    const L = Math.floor((cols - W) / 2);
    const R = L + W;
    const a = L + 2;
    const e = R - 2;
    const w = e - a;
    const last = t - 2;
    // below the text there has to be room for the button, its charges and a note
    const above = w < 70 || bottom - 1 - (end + 3) < 13;

    // two halves of one window, open where the text is
    const open = (r0: number, r1: number, lid: number) => {
      for (let r = r0; r <= r1; r++)
        for (const c of [L, R - 1]) put(r, c, "|", 0.34);
      rule(lid, L, W, 0.34);
      for (const c of [L, R - 1]) put(lid, c, "+", 0.34);
    };

    if (last - top >= 8) {
      open(top, last, top);
      text(top + 1, a, "SUNDRY", 1);
      const hi = Math.max(
        a + 8,
        Math.round((s.title.x + s.title.w / 2 - s.ox) / cw) - 13,
      );
      greeting(top + 1, hi);
      text(
        top + 1,
        a + 12,
        fit(
          hi - a - 15,
          "Coffee    Brewing    Shops",
          "Coffee    Brewing",
          "Coffee",
        ),
        0.65,
      );
      rule(top + 3, L + 1, W - 2, 0.28);
      const r0 = top + 5;
      const spare = last - r0 + 1;
      const h = Math.min(24, spare);
      if (above && h >= 8) {
        // on a phone what matters is above the headline, where every phone shows it
        const pw = Math.min(w, 64);
        const x = a + Math.floor((w - pw) / 2);
        if (pays) paying(x, pw, Math.min(2, h - 8), 0, 0).draw(r0);
        else {
          const free = Math.min(3, h - 7);
          totalling(x, pw, free).draw(r0);
          paying(x, pw, 0, 0, 0).draw(r0 + free + 3);
        }
      } else if (above && w >= 88) {
        // on its side there is only room for the button and its charges next to each other
        const left = Math.floor(w * 0.62);
        if (pays) paying(a, w, 0, left).draw(r0);
        else {
          totalling(a, left - 4, 1).draw(r0);
          paying(a + left, w - left, 0, 0, 0).draw(r0);
        }
      } else {
        const list = w >= 88;
        const pw = Math.min(
          Math.round(h * 1.2) + 4,
          Math.floor(w * (list ? 0.28 : 0.42)),
          Math.max(12, w - 34),
        );
        bag(r0, a, pw, h);
        const c = a + pw + 2;
        const dw = list ? Math.floor((e - c - 5) * 0.52) : e - c;
        column(
          r0,
          r0 + h - 1,
          [
            naming(c, dw),
            stars(c, dw, 5),
            sizing(c, dw, 4),
            grinding(c, dw, 2),
            message(c, dw, 1, dw >= 34 ? 3 : 0),
            adding(c, dw),
          ],
          2,
        );
        if (list) {
          const x = c + dw + 5;
          const rowsOf: Block[] = shelf.slice(0, 6).map((p, i) => ({
            rank: i + 1,
            h: 1,
            draw: (r) => {
              text(r, x, p!.name, 0.75);
              right(r, e, p!.price, 0.6);
            },
          }));
          column(
            r0,
            r0 + h - 1,
            [
              {
                rank: 0,
                h: 1,
                draw: (r) => text(r, x, "You may also like", 0.9),
              },
              ...rowsOf,
            ],
            2,
          );
        }
      }
    }

    const r0 = end + 2;
    // a tall window has room for a shelf above the text as well, so the one below shows other products
    let from = 0;
    if (last - (top + 5) + 1 >= 35) {
      cards(last - 7, a, w, 0, true);
      from = Math.min(MORE.length - 1, Math.floor((w + 2) / (CARD + 2)));
    }
    let floor = bottom - 1;
    if (floor - r0 >= 6) {
      open(r0 - 1, bottom, bottom);
      const n = Math.floor((w + 2) / (CARD + 2));
      if (w >= 70 && floor - r0 >= 36 && n >= 1) {
        cards(floor - 6, a, w, from);
        text(floor - 8, a, w < 88 ? "" : "More from Sundry", 0.9);
        if (w < 88) also(floor - 8, a, w);
        rule(floor - 10, L + 1, W - 2, 0.24);
        floor -= 12;
      }
      if (w >= 70) {
        const half = Math.floor((w - 5) / 2);
        column(r0 + 1, floor, details(a, half, true), 2);
        column(
          r0 + 1,
          floor,
          above
            ? [
                heading(e - half, half, "Your order", "1 item"),
                items(e - half, half, false),
              ]
            : summary(e - half, half, true),
          2,
        );
      } else {
        // on a phone the order comes first, above the fade, and other products run out below it
        const high = Math.min(floor, r0 + 8);
        column(r0, high, [naming(a, w), sizing(a, w, 3), adding(a, w)], 1);
        if (floor - high >= 7) cards(high + 3, a, w, 0);
      }
    }
  }

  // the size at which every window finds a place, or the smallest that can still be read
  let cell: Cell = { w: 0, h: 0 };
  const frame = roomy
    ? Math.min(cols / 2 - (side < 34 ? 2 : 3), 126)
    : Math.min(cols - (cols > 70 ? 6 : 2), 118) / 2;
  const sides: [number, number] = [
    Math.max(8, s.ox + (cols / 2 - frame) * cw + 6),
    Math.min(s.w - 8, s.ox + (cols / 2 + frame) * cw - 6),
  ];
  // what Pay charged is right below it, so its window may cover the gap between them but nothing more
  search: for (const more of [0, 16, 32])
    for (let w = Math.max(9, s.cw * 1.12); w >= 6; w -= 0.5) {
      const cx = Math.round(w * s.dpr);
      cell = { w: cx / s.dpr, h: Math.round(cx * 2.15) / s.dpr };
      for (const [b, { from, cols: n }] of lenses) {
        const px = {
          x: s.ox + from.c * cw,
          y: from.r * ch,
          w: from.w * cw,
          h: from.h * ch,
        };
        b.lens = placeLens(
          s,
          sides,
          b.id === "pay" ? 10 + more : 0,
          px,
          Math.max(n * cell.w + PAD.x * 2, Math.min(s.w - 16, px.w + 14)),
          2 * cell.h + PAD.y * 2,
        );
      }
      if ([...lenses.keys()].every((b) => b.lens)) break search;
    }

  for (const b of lenses.keys()) b.idle = !b.lens;

  return { data, sites, cell };
}

const meet = (a: Px, b: Px, gap: number) =>
  a.x < b.x + b.w + gap &&
  b.x < a.x + a.w + gap &&
  a.y < b.y + b.h + gap &&
  b.y < a.y + a.h + gap;

/**
 * Where the window opens: over the part it belongs to and between the sides of the shop, moved only as far as
 * the text asks for. With `hang` it starts level with the bottom of the part and moves down by at most that much.
 */
function placeLens(
  s: Stage,
  [min, max]: [number, number],
  hang: number,
  from: Px,
  w: number,
  h: number,
): Px | undefined {
  // a small phone has no room to spare, so there it may reach over the sides
  const [left, right] = w > max - min ? [6, s.w - 6] : [min, max];
  if (w > right - left) return;
  const y0 = hang ? from.y + from.h + 1 - h : from.y + (from.h - h) / 2;
  const middle = from.x + (from.w - w) / 2;
  const xs = [
    ...(Math.abs(w - from.w) < 30 ? [middle] : []),
    from.x + from.w + 10 - w,
    from.x - 10,
    middle,
  ].map((x) => Math.round(Math.min(right - w, Math.max(left, x))));
  for (let d = 0; d <= (hang || from.h * 4); d += 2)
    for (const y of [y0 + d, y0 - d])
      for (const x of xs) {
        const b = { x, y: Math.round(y), w, h };
        if (
          b.y >= s.nav + 8 &&
          b.y + h <= s.h - 8 &&
          !s.ink.some((o) => meet(b, o, 10))
        )
          return b;
      }
}

/** Where the note goes: beside its part, fully on screen, and never on the headline, the text or the button. */
export function placeNote(
  s: Stage,
  part: Px,
  w: number,
  h: number,
  note: Site["note"],
): Px & { end: boolean } {
  const up = part.y - h - 7;
  const down = part.y + part.h + 7;
  const far = part.x + part.w - w;
  const spots = (note === "down" ? [down, up] : [up, down]).flatMap((y) => [
    { x: part.x, y, w, h, end: false },
    // as far to the right as the text asks for, while that is still beside the part
    ...s.ink
      .filter((o) => meet({ x: part.x, y, w, h }, o, 8))
      .map((o) => ({ x: Math.ceil(o.x + o.w + 9), y, w, h, end: false }))
      .filter((o) => o.x < part.x + part.w - 20),
    { x: far, y, w, h, end: true },
  ]);
  const left = { x: part.x - w - 9, y: part.y, w, h, end: true };
  if (note === "end") spots.sort((p, q) => +q.end - +p.end);
  if (note === "side") spots.unshift(left);
  else
    spots.push({ x: part.x + part.w + 9, y: part.y, w, h, end: false }, left);
  const fits = (b: Px) =>
    b.x >= 8 &&
    b.x + w <= s.w - 8 &&
    b.y >= s.nav + 4 &&
    b.y + h <= s.h - 8 &&
    !s.ink.some((o) => meet(b, o, 8));
  const x = Math.min(s.w - 8 - w, Math.max(8, part.x));
  return (
    spots.find(fits) ??
    [up, down].map((y) => ({ x, y, w, h, end: false })).find(fits) ?? {
      x,
      y: s.nav + 6,
      w,
      h,
      end: false,
    }
  );
}
