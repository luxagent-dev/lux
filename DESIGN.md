# Lux design rules

Read this before you change anything people see. It covers public pages and the signed-in dashboard. The model is the homepage ([app/homepage](app/homepage), live at [luxagent.dev](https://luxagent.dev)) and its [console](https://luxagent.dev/#console).

- Use only the values and components below. Rules have codes so a review can point at one.
- If nothing fits, use the closest component here and say so in the pull request. You must not invent a style, a color, or a size.
- If the homepage and the console disagree, the homepage wins except where this guide specifies a dashboard rule.
- The goal is precision, not novelty. A new visual element must solve a concrete reading or interaction problem. Prefer improving the spacing, alignment, typography and hierarchy of existing elements before adding one.

File names below are in `app/homepage` unless they have a path.

## Color

**C1.** Pages must be neutral first: near-black surfaces, gray text, one cream button. A screen must still make sense in black and white.

**C2.** Surfaces must use these values. Tokens are in [landing.css](app/homepage/landing.css).

| Role                       | Value                  | Token or class                        |
| -------------------------- | ---------------------- | ------------------------------------- |
| Page                       | `#040404`              | `bg-page`                             |
| Card, panel, console       | `#0a0a0a`              | `bg-card`                             |
| Segmented control track    | `#111`                 | `bg-[#111]`                           |
| Menu, tooltip              | `#171717`              | `bg-[#171717]`                        |
| Dialog                     | `#141414`              | `bg-[#141414]`                        |
| Main button                | `#f3efe6`              | `bg-cream`                            |
| Console control            | white at 4%            | `bg-white/[0.04]`                     |
| Chosen segment             | `#262626`              | `bg-[#262626]`                        |
| Row hover, then chosen row | white at 3.5%, then 7% | `bg-white/[0.035]`, `bg-white/[0.07]` |
| Line between sections      | `#1b1b1b`              | `border-[#1b1b1b]`                    |
| Line inside a panel        | `#1d1d1d`              | `border-line`                         |
| Edge of a card             | `#1f1f1f`              | `border-line-strong`                  |
| Line between rows          | white at 5%            | `border-white/[0.05]`                 |
| Edge of a console control  | white at 10%           | `border-white/[0.1]`                  |

**C3.** Text must use these values. Every gray passes 4.5:1 on the page, a card, and a menu.

| Role                                 | Value     | Class            |
| ------------------------------------ | --------- | ---------------- |
| Hovered or chosen item               | `#ffffff` | `text-white`     |
| Headings, main text on a page        | `#f4f4f2` | `text-ink`       |
| Titles in the console                | `#ededeb` | `text-[#ededeb]` |
| Body text in the console             | `#c4c4c2` | `text-[#c4c4c2]` |
| Text under a title, unselected items | `#a4a4a2` | `text-[#a4a4a2]` |
| Text under a page heading            | `#949494` | `text-muted`     |
| Labels, ages, counts, icons at rest  | `#858585` | `text-[#858585]` |
| Text on cream                        | `#141414` | `text-[#141414]` |

**C4.** Color must carry its standard meaning, and must not decorate. In the Findings inbox only, the red danger token also marks Invalid with an X (D3a): a finding was determined not to be valid. Duplicate remains neutral.

| Meaning                                  | Value     | Token     |
| ---------------------------------------- | --------- | --------- |
| Added, passing, fixed, open pull request | `#4cb862` | `success` |
| Removed, failing, closed pull request    | `#f0565f` | `danger`  |
| Merged pull request                      | `#ab7df8` | `merged`  |
| Needs a look, not broken                 | `#e08f35` | `warning` |

**C5.** Blue `#5fb4e3` (`accent`) and gold `#edc26b` (`highlight`) are brand accents. Blue is for keyboard focus and the hero. Gold is for one small highlight in a section, such as the pointer in `replay-player.tsx`. Neither may show a status, a severity, or a chart series, except gold may identify active work and fix verification in the Findings inbox (D3a). Use a semantic token for that purpose with a contrast-safe light-theme value; do not reuse the brand token elsewhere.

**C6.** Severity must stay neutral gray and have a word. Outside the Findings inbox, copy `SeverityMark` in `console-parts.tsx`. In the inbox use the four-cell severity grid (D3a); do not color its cells or use it to represent workflow state.

**C7.** Color must never be the only signal. Put a word, an icon, or a sign (+ or −) beside it.

**C8.** You must not use gradients or colored glows as decoration. The only two lights are the gray one behind a section's main panel (`.lit` in `landing.css`) and `Glow` in `motion.tsx`, used in `how-it-works.tsx`.

## Type

**T1.** Use three families, set in `homepage.tsx`. You must not add a fourth.

| Family          | Class       | For                                                    |
| --------------- | ----------- | ------------------------------------------------------ |
| Lux Display     | `serif`     | Page, section and card headings, and one big value     |
| Instrument Sans | `font-sans` | Text on public pages, and the title of an open finding |
| Inter           | `font-ui`   | Console, menus, navigation, controls                   |

Monospace is only for code and commands.

**T2.** Text must use one of these sizes. "Then" marks a step up on a wider screen. A `rem` shrinks on small laptops, so anything under `0.9375rem` must have a floor, as in `text-[max(0.875rem,12px)]`.

| Use                          | Size / line height                                  | Copy from                         |
| ---------------------------- | --------------------------------------------------- | --------------------------------- |
| Hero                         | 2.625, then 3.75rem / 1.02                          | `hero.tsx`                        |
| Section heading              | 2.375, 3, then 3.5rem / 1.06                        | `SectionHeading` in `ui.tsx`      |
| Large card heading           | 2, then 2.25 or 2.5rem / 1.1                        | `how-it-works.tsx`, `pricing.tsx` |
| Small card heading           | 1.875rem / 1.12                                     | `bento.tsx`                       |
| One big value                | 2.25, then 3rem / 1.1                               | `FindingPane`                     |
| Text under a section heading | 1.125rem / 1.75rem, then 1.25rem / 1.875rem, medium | `SectionHeading`                  |
| Text in a card, links        | 1.125rem / 1.75rem, medium                          | `how-it-works.tsx`                |
| Rows on a page               | 1.0625rem / 1.5rem                                  | `Rows` in `bento.tsx`             |
| Footer labels                | 1rem / 1.5rem, medium                               | `footer.tsx`                      |
| Title of an open item        | 1.625rem / 2rem, weight 650                         | `title` in `console-finding.tsx`  |
| Console and control text     | `max(0.9375rem,13px)` / 1.45                        | `console-demo.tsx`                |
| Menus                        | `max(0.8125rem,13px)`                               | `console-menu.tsx`                |
| Labels and times             | 0.875, 0.8125 or 0.75rem, each `max(…,12px)`        | `replay-player.tsx`               |
| Fields on a phone            | 16px, so iPhones don't zoom in                      | `console-details.tsx`             |

**T3.** Weights must be 400, 500, or 650. Use 400 for the serif, 500 for titles and page text, and 650 for a conclusion or an open item's title.

**T4.** Write in sentence case. You must not use all capitals, spaced-out letters, or a small label above a heading.

**T5.** Numbers that line up must use `tabular-nums`.

**T6.** Hierarchy comes from type, not additional decoration. Choose a primary reading line, a secondary line and tertiary metadata. Use the existing weights, sizes and text roles; do not promote every label to the same contrast or weight. Align the line boxes and optical baselines of text and its icons.

## Layout

**L1.** A public page must sit in `.landing` with `Nav` and `Footer`. Its parts must use `Section`, `Container` and `SectionHeading` from [ui.tsx](app/homepage/ui.tsx). Put its components in `app/homepage`: `landing.css` only builds classes used there.

**L2.** Content must be at most `78rem` wide, with `1.25rem` side padding on phones and `1.5rem` from 640px. Running text must stop at `44rem`.

**L3.** Sections must have `py-20`, then `lg:py-[7.5rem]`, and a line above. Leave `mb-10`, then `lg:mb-14`, under a section heading.

**L4.** Cards must have `p-6`, `sm:p-8`, and `lg:p-10` when they are half the page or wider. Leave `gap-4` between cards.

**L5.** Breakpoints are 640 (`sm`), 768 (`md`) and 1024px (`lg`). Below 1024px, lists and details must stack or become separate screens, as in `console-demo.tsx`. No page may scroll sideways at any width from 320px.

**L6.** Titles must keep one left edge in every state. A marker, such as an unread dot, must have its own fixed column, even when it is empty. Copy the finding rows in `console-demo.tsx`.

**L7.** Use a consistent spacing scale. For dense dashboard layouts, use a 4px reference increment (4, 8, 12, 16, 20, 24, 32, 40, 64 at the reference scale), expressed through the existing dashboard units and tokens. Define one column template for each repeating list or table. Align headings, titles and content edges, then align secondary text and numbers to fixed baseline and trailing-edge guides. Optical corrections to icon centers or glyph strokes are allowed; do not introduce arbitrary layout gaps. Adapt deliberately to narrow screens and larger text; never force a fixed height that clips meaningful content.

**L8.** Make a screen calm by removing anything that does not communicate information or afford an action. No ornamental rails, redundant indicator dots, gratuitous chips, decorative outlines, inset cards or motion that merely draws attention. Use the existing neutral row hover and selection surfaces, typography, separators, and meaningful state marks. A selected row should not gain a new visual language.

## Surfaces

**S1.** Corners must be one of these:

| Radius      | For                                            |
| ----------- | ---------------------------------------------- |
| `1.25rem`   | Cards and panels                               |
| `0.75rem`   | A box inside a card, dialogs                   |
| `0.625rem`  | Segmented controls, steps, screenshots         |
| `0.5rem`    | Console buttons, fields, menus, chosen rows    |
| `0.4375rem` | Icon buttons, items inside a segmented control |
| `0.375rem`  | Menu items, tooltips                           |
| `0.25rem`   | Small marks, focus on text links               |
| full        | Page buttons, round marks                      |

**S2.** Panels must be flat, with a 1px edge. Shadows are only for menus (`console-menu.tsx`), dialogs (`console-dialog.tsx`), a `.lit` panel, and the cream button on hover.

**S3.** You must not put a card in a card. Split a card with a 1px line, as `bento.tsx` does.

## Components

**P1.** Reuse these. You must not make a second version of one.

| Need                   | Copy                                            | Notes                                                                 |
| ---------------------- | ----------------------------------------------- | --------------------------------------------------------------------- |
| Button on a page       | `PillButton` in `ui.tsx`                        | `3.75rem` high. Cream for the main action, dark for the other         |
| Button in the console  | `Button` in `console-parts.tsx`                 | `2.125rem` high, `2.5rem` below 1024px. `strong` is cream             |
| Icon button            | `Filter` in `console-filter.tsx`                | Needs `aria-label` and `data-tip`                                     |
| Text link on a page    | The link in `how-it-works.tsx`                  | Bright text and an arrow                                              |
| Link inside a sentence | `Jump` in `console-finding.tsx`                 | Always underlined                                                     |
| Choose one of a few    | The segmented controls in `replay-player.tsx`   | Radix `ToggleGroup` with `.glide`                                     |
| Menu, choices, filters | `console-menu.tsx`, `console-filter.tsx`        | Chosen filters show as `Chips` under the header                       |
| List of findings       | The finding rows in `console-demo.tsx`          | In the dashboard inbox, the workflow mark is at the right end of the row (D3a) |
| Name and value         | `Rows` in `bento.tsx`                           | A `dl`, with values on the right                                      |
| Settings               | `Block`, `List`, `Row` in `console-rows.tsx`    |                                                                       |
| Table of items         | `RunRow`, `Group` in `console-parts.tsx`        | One column template for every row. Two lines per row below 1024px     |
| Steps of a replay      | The step list in `replay-player.tsx`            | The failing step is red                                               |
| Code change            | `DIFF_LOOK` and `Counts` in `console-parts.tsx` | A sign and a tint on each line                                        |
| Status                 | `StatusMark`, `PullMark` in `console-parts.tsx` | Outside the Findings inbox (D3a): open is a ring, in progress a half ring, fixed a green check |
| Nothing to show        | `nothing` and `empty` in `console-demo.tsx`     | Says what is missing, and gives one next step                         |

**P2.** A view must have at most one cream button.

**P3.** Icons must come from `Icon` in [icons.tsx](app/homepage/icons.tsx), or [web/icons.tsx](web/icons.tsx) in the dashboard. Use `1.0625rem` in the console and `1.25rem` on pages. You must not use emoji or draw a new icon.

## Motion

**M1.** Motion must answer an action or show a change of state. Use 100ms for rows, 200ms for buttons, 300ms for cards, 110ms for menus, and 400ms for the sliding highlight.

**M2.** With reduced motion on, nothing may move or play by itself, and everything must still be readable. Use `useReducedMotion` in `motion.tsx`.

**M3.** Text must be on the page without scripts. You must not fade in sections on scroll.

## Access

**A1.** Every control must work by keyboard and show the 2px blue focus outline from `landing.css`. You must not remove an outline without putting the same signal on the element around it.

**A2.** Text must reach 4.5:1, and icons that carry meaning 3:1. On these surfaces, no text may be darker than `#858585`.

**A3.** Below 1024px, controls must be at least `2.5rem` high. Main actions must be at least `2.75rem`.

**A4.** Anything clickable must say what it opens. You must not make people click unlabeled shapes to find out.

## Words

**W1.** Cut text that restates a label or explains the design. A product view must look like the real product: no "demo", "example", or notes about how it works.

**W2.** Page text for the homepage is in `content/site.ts`. Everything it says must be true of Lux today.

## Dashboard

**D1.** Colors, sizes, spacing and corners must come from the tokens in [web/style.css](web/style.css), and controls from `web/ui.tsx` or Kumo. `bun run lint` checks this.

**D2.** The dashboard must match the homepage console: font, cream main button, blue focus outline, menu corners, and neutral unread and urgent marks. Unread is a neutral dot next to the title, in a column that stays when the dot goes, and a brighter title. Each color token in [web/style.css](web/style.css) holds its light and its dark value, and people choose light, dark or system.

**D3.** The dashboard is inbox first. It must open on Findings with nothing open. From 1024px, the list is on the left and the finding on the right, with a 1px line between them. Opening a finding must leave the list where it was. With nothing open, the right side has a large `BugIcon` and the number of unread findings, the same number as beside Findings in the sidebar. Below 1024px, the list and the finding are separate screens. A row has two lines: title and workflow mark, then severity, page and age. Follow D3a in the inbox. A finding has its place in the list ("2 of 7") and the steps to its neighbors at the top right. Everything else a list can do is in its one filter menu, and what is on shows as chips.

**D3a. Findings inbox reference.** The approved minimalist reference is the middle list pane only. Keep the existing sidebar, detail pane, filter behavior, selection, and navigation. At the nominal 388px reference width, the header is 44px high and the single-title-line row is 64px high. Use a fixed 8px marker column, 8px column gaps, a 24px left title/header/metadata edge, and a 32px trailing column with 16px right inset. Internally the row has 12px vertical padding, a 20px title line, a 4px inter-line gap and a 16px metadata line. The title line uses 13px Inter; metadata and time use 12px Inter with tabular age. Keep the icon line and the title line centered together; align the age and metadata to the same baseline. Status icons have a 16px visual footprint in a 20px layout area, with optically consistent strokes. Use a plain full-row neutral selection fill and quiet 1px dividers; no selection rail, extra border, elevation, or animation. Use the token equivalents rather than copying mockup-specific colors or hardcoding reference dimensions. The reference geometry can expand for large text and narrow screens; keep fixed column alignment and no sideways overflow.

- **Severity:** a 12px square, 2×2 cells (5px each with a 2px gap at the reference). Fill bottom-left for low, both bottom cells for medium, those plus top-left for high, and all four for critical. Empty cells remain visibly muted, filled cells neutral, and the readable severity word always follows. Severity is not workflow progress.
- **Workflow:** align a single mark in the trailing column. Triage: neutral inbox/tray. Planned: neutral calendar. In progress: gold wrench, static (a person is working). Checking fix: gold verification spinner only while a fix check is pending. Fixed: green check. Invalid: red X. Duplicate: neutral chain link, never overlapping copy squares. Icons are semantic and subtle; use the shared dashboard icon set and avoid inventing new symbols for custom workflows. Custom states must retain their actual names and use the workflow category's neutral or completed/canceled fallback instead of inferring meaning from the name. Respect reduced motion by rendering the spinner static.
- **Labels:** the status mark must expose its exact workflow name on hover and keyboard focus, and to screen readers. The inbox workflow mark is independently keyboard-focusable; a focus on the mark reveals only its label, without opening or selecting the finding. A tooltip contains the name only, not a duplicate dot, glyph, explanatory badge, or colored background. On touch, make the text available without hover. Never change row selection or the status merely for reading a label. Preserve unread marks and existing keyboard and bulk-selection behavior.
- **Reference review:** compare the resulting pane to the approved geometry, then verify light/dark themes, narrow widths, long titles, status customizations, accessibility and reduced-motion behavior before considering the design shipped. Do not retrofit this inbox-only workflow mark or severity grid into unrelated surfaces without a separate review.

**D4.** The sidebar must have a workspace menu that holds Settings, and round search and new-run buttons. Projects are a group that folds. The main content must sit in a rounded panel on a darker frame (`--console-backdrop`). Phones have no frame, and a tab bar instead of the sidebar.

**D5.** Search will be its own page, with type filters across the top.

**D6.** Lengths in the dashboard are multiples of `--u`, the size the homepage gives one `rem` in the same window. Text uses `--text-console`, `--text-menu`, `--text-title`, `--text-page` or `--text-answer`, and `--text-xs` for a label. Corners use the `--radius-*` tokens. Buttons, menus, selects and inputs come from `web/arc`, and icons from [web/icons.tsx](web/icons.tsx).

## Do and don't

| Do                                                                           | Don't                                                                                           |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `text-danger` on "Charged twice", because it failed (`bento.tsx`)            | Color 86 squares blue and gold and explain them in a legend (`app/report-eye.tsx`)              |
| List findings by title, with severity and page under it (`console-demo.tsx`) | Make people hover over a shape to learn what it is (`app/report-eye.tsx`); the accessible workflow marks in D3a are the inbox-only exception |
| Use `Section` and `SectionHeading` on a new page (`replay.tsx`)              | Start a CSS module with its own colors (`app/evidence.module.css`, `app/site-frame.module.css`) |
| `text-[max(0.875rem,12px)]` for a small label (`replay-player.tsx`)          | `text-[0.875rem]` alone, which is 11.4px on a small laptop                                      |
| One title edge, with a column for the unread dot (`finding-list.tsx`)        | Push an unread title over to make room for its dot                                              |

## Where today's code differs

Don't copy these. Fix them when you next work on the file.

- The homepage and console use about 70 grays. The tables above are the ones to use. The nearest listed gray replaces the rest, such as `#8a8a8a`, `#9a9a9a`, `#b4b4b2` and `#dcdcda`.
- Some small text is too dark for A2: group counts (`#767676`, `console-parts.tsx`), step times (`#7f7f7f`, `replay-player.tsx`), step numbers (`#7b7b7b`, `how-it-works.tsx`), and the text under the hero (`#7d7d7d`).
- The second half of the replay heading is `#6e6e6e`. That passes for large text only, so keep it to `SectionHeading`.
- `replay-player.tsx` has one 0.875rem corner, a shadow under the page it shows, and a Before and After control that is 2rem high on phones.
- The focus outline on the cards in `bento.tsx` is cream. Every other one is blue.
- Guides, pricing, privacy, terms, support, `/bugs` and `/accuracy` still use the older style in `app/site-frame.module.css`.

## Checklist

Every pull request that changes what people see must include:

1. Screenshots at 390 and 1440px wide, next to the homepage or console part it follows.
2. The answers to these, with a reason for each "no":
   - Does every color, size, corner and shadow come from this guide?
   - Which components does it reuse? If one didn't fit, which was closest?
   - Does it work by keyboard, with reduced motion, and without sideways scroll at 320px?
   - Do titles keep their left edge in every state, and do repeated rows share a column/baseline template?
   - Do spacing, type hierarchy and icon alignment follow the reference scale? Did we remove unnecessary decoration rather than adding it?
   - Is every sentence needed and true?
