# Lux design rules

Read this before you change anything people see. It covers public pages and the signed-in dashboard. The model is the homepage ([app/homepage](app/homepage), live at [luxagent.dev](https://luxagent.dev)) and its [console](https://luxagent.dev/#console).

- Use only the values and components below. Rules have codes so a review can point at one.
- If nothing fits, use the closest component here and say so in the pull request. You must not invent a style, a color, or a size.
- If the homepage and the console disagree, the homepage wins except where this guide specifies a dashboard rule.
- The goal is precision, not novelty. A new visual element must solve a concrete reading or interaction problem. Prefer improving the spacing, alignment, typography and hierarchy of existing elements before adding one.
- `bun run lint` fails on a new color, font, size, weight, corner, shadow, or page frame that isn't here. Older ones are listed in [scripts/old-styles.json](scripts/old-styles.json), and that list can only get shorter.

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

The top bar has values of its own, in `nav.css`. You must not use them anywhere else, and `bun run lint` checks that.

| Role in the top bar             | Value            |
| ------------------------------- | ---------------- |
| Name, menu button               | `#ececea`        |
| Links at rest                   | `#b4b4b2`        |
| Links in the list on a phone    | `#f2f2f0`        |
| The desktop bar after scrolling | `#040404` at 86% |

Below 1024px the homepage, Blog, guides, Support and hosted account forms share a sticky 52px bar. It stays solid `#040404` as the page scrolls. Show only the logo, name and menu button. The menu shows Sign in and Get started for visitors or Dashboard for members. Leave 4px above and below the 44px button, plus the phone’s safe area. Privacy and Terms use their own navigation.

The two lines at the end of the homepage also have their own: `#7d7a74` and `#f2eee6`, with an arrow in `#ffa729`. They are only in `footer.css`.

**C4.** Color must carry its standard meaning, and must not decorate. In dashboard findings, the red danger token also marks Invalid with an X (D3a): a finding was determined not to be valid. Duplicate remains neutral.

| Meaning                                  | Value     | Token     |
| ---------------------------------------- | --------- | --------- |
| Added, passing, fixed, open pull request | `#4cb862` | `success` |
| Removed, failing, closed pull request    | `#f0565f` | `danger`  |
| Merged pull request                      | `#ab7df8` | `merged`  |
| Needs a look, not broken                 | `#e08f35` | `warning` |

The enabled **Merge** button in a fix review uses the green merge button tokens with white text. It turns neutral when disabled. Use a single green check for **Ready to merge**.

**C5.** Blue `#5fb4e3` (`accent`) and gold `#edc26b` (`highlight`) are brand accents. Blue is for keyboard focus and the hero. Gold is for the hero, and for one small highlight in a section, such as a label on one card. In the hero, gold is code with a bug and blue is its fix. Neither may show a status, a severity, or a chart series, except gold may identify active work and fix verification in dashboard findings (D3a). Use a semantic token for that purpose with a contrast-safe light-theme value; do not reuse the brand token elsewhere.

**C6.** Except on individual runs (D11), severity must stay neutral gray and have a word. Use the four-cell severity grid (D3a), `SeverityMark` in [web/severity-mark.tsx](web/severity-mark.tsx), on public pages too; do not color its cells or use it to represent workflow state.

**C7.** Color must never be the only signal. Put a word, an icon, or a sign (+ or −) beside it.

**C8.** You must not use gradients or colored glows as decoration. The only lights are the hero's (`code-background.tsx`), the black hole of the homepage and the account pages (`black-hole-gl.ts`), the gray one behind a section's main panel (`.lit` in `landing.css`), and `Glow` in `motion.tsx`.

## Type

**T1.** Use three families, set in `homepage.tsx`. You must not add a fourth.

| Family          | Class       | For                                                    |
| --------------- | ----------- | ------------------------------------------------------ |
| Lux Display     | `serif`     | Page, section and card headings, and one big value     |
| Instrument Sans | `font-sans` | Text on public pages, and the title of an open finding |
| Inter           | `font-ui`   | Console, menus, navigation, controls                   |

Monospace is only for code and commands. Each family has a stand-in of the same width in `landing.css`, for the moment before it loads. You must not use a stand-in by its own name anywhere else.

**T2.** Text must use one of these sizes. "Then" marks a step up on a wider screen. A `rem` shrinks on small laptops, so anything under `0.9375rem` must have a floor, as in `text-[max(0.875rem,12px)]`.

| Use                          | Size / line height                                                                                                                                             | Copy from                        |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Hero                         | 2.25, then 3.75rem / 1.02. From 1024px, 62.6px in a 1440 x 900 window, and in proportion                                                                       | `hero.tsx`, `landing.css`        |
| Section heading              | 2.375, 3, then 3.5rem / 1.06                                                                                                                                   | `SectionHeading` in `ui.tsx`     |
| Large card heading           | 2, then 2.25 or 2.5rem / 1.1                                                                                                                                   | `pricing.tsx`                    |
| Small card heading           | 1.875rem / 1.12                                                                                                                                                | `HEADING` in `reading/prose.tsx` |
| One big value                | 2.25, then 3rem / 1.1                                                                                                                                          | `FindingPane`                    |
| Text under a section heading | 1.125rem / 1.75rem, then 1.25rem / 1.875rem, medium                                                                                                            | `SectionHeading`                 |
| Text in a card, links        | 1.125rem / 1.75rem, medium                                                                                                                                     | `pricing.tsx`                    |
| Rows on a page               | 1.0625rem / 1.5rem                                                                                                                                             | `features.css`                   |
| Top bar                      | Name 1.375rem / 1.5. Links and button `max(1rem,16px)` / 1, medium. Links in a phone menu 1.25rem. Get started and Dashboard use `max(1rem,16px)` in the menu. | `nav.css`                        |
| Code beside a bug's fix      | `max(0.9375rem,13px)`, 12px from 1024px, 1rem from 1400px                                                                                                      | `features.css`                   |
| Footer                       | The values at the top of `footer.css`: name, title, link and note. 1rem under an account form                                                                  | `footer.css`                     |
| End of the homepage          | Two lines, 60px / 70px in a window 1512px wide. On a phone, the size that fits the second line                                                                 | `footer.css`                     |
| Blog                         | Title 32, then 40px / 1.1. On a card: title 24px / 1.2, everything else 16px / 24px                                                                            | `blog/post-list.tsx`             |
| Post                         | Title 32, then 40px / 1.1. `h2` 26px / 1.2. Text 16px / 24px. Contents, replay and end 14px. Corners 4px                                                       | `blog/post-page.tsx`             |
| Title of an open item        | 1.625rem / 2rem, weight 650                                                                                                                                    | `title` in `console-finding.tsx` |
| Console and control text     | `max(0.9375rem,13px)` / 1.45                                                                                                                                   | `console-demo.tsx`               |
| Menus                        | `max(0.8125rem,13px)`                                                                                                                                          | `console-menu.tsx`               |
| Labels and times             | 0.875, 0.8125 or 0.75rem, each `max(…,12px)`                                                                                                                   | `pricing.tsx`                    |
| Fields on a phone            | 16px, so iPhones don't zoom in                                                                                                                                 | `console-details.tsx`            |

**T3.** Weights must be 400, 500, or 650, and 450 for the links of the footer. Use 400 for the serif, 500 for titles and page text, and 650 for a conclusion or an open item's title.

**T4.** Write in sentence case. You must not use all capitals, spaced-out letters, or a small label above a heading.

**T5.** Numbers that line up must use `tabular-nums`.

**T6.** Hierarchy comes from type, not additional decoration. Choose a primary reading line, a secondary line and tertiary metadata. Use the existing weights, sizes and text roles; do not promote every label to the same contrast or weight. Align the line boxes and optical baselines of text and its icons.

## Layout

**L1.** A public page must be in `app/(public)`, whose layout adds the shared `Nav` and `Footer`. Its parts must use `Section`, `Container` and `SectionHeading` from [ui.tsx](app/homepage/ui.tsx). Put its components in `app/homepage`: `landing.css` only builds classes used there.

**L2.** The top bar, the footer and the sections of the homepage must share their edges on every page: `Container` with `wide`. That is `94vw`, at most `112rem`, from 1280px. Below that it is the whole window, at most `96rem`, with `1.25rem` side padding on phones and `1.5rem` from 640px. Over an account form, the bar ends with the panel beside the form. Running text must stop at `44rem`.

**L3.** Sections must have `py-20`, then `lg:py-[7.5rem]`, and a line above. Leave `mb-10`, then `lg:mb-14`, under a section heading.

**L4.** Cards must have `p-6`, `sm:p-8`, and `lg:p-10` when they are half the page or wider. Leave `gap-4` between cards.

**L5.** Breakpoints are 640 (`sm`), 768 (`md`) and 1024px (`lg`). Below 1024px, lists and details must stack or become separate screens, as in `console-demo.tsx`. No page may scroll sideways at any width from 320px.

**L5a.** The connections above the pricing are cells with a line at their left and no box (`connect.tsx`): four in a row from 1024px, two below that. Names stand at one distance under the logos, so they line up. Where a pointer can hover, a logo is one flat gray, and its cell's own colors fade in under the pointer. Elsewhere it always has its colors, and so do the logos of the coding agents. Each available connection links to its guide across the whole cell. An arrow appears at the top right on hover or keyboard focus and stays visible on touch screens. Upcoming connections say "Coming soon" there and have no link.

**L6.** Titles must keep one left edge in every state. A marker, such as an unread dot, must have its own fixed column, even when it is empty. Copy the finding rows in `console-demo.tsx`.

**L7.** Use a consistent spacing scale. For dense dashboard layouts, use a 4px reference increment (4, 8, 12, 16, 20, 24, 32, 40, 64 at the reference scale), expressed through the existing dashboard units and tokens. Define one column template for each repeating list or table. Align headings, titles and content edges, then align secondary text and numbers to fixed baseline and trailing-edge guides. Optical corrections to icon centers or glyph strokes are allowed; do not introduce arbitrary layout gaps. Adapt deliberately to narrow screens and larger text; never force a fixed height that clips meaningful content.

**L8.** Make a screen calm by removing anything that does not communicate information or afford an action. No ornamental rails, redundant indicator dots, gratuitous chips, decorative outlines, inset cards or motion that merely draws attention. Use the existing neutral row hover and selection surfaces, typography, separators, and meaningful state marks. A selected row should not gain a new visual language.

## Reading pages

For guides, docs, policies, and any other page people read. Values marked **new** have no example on the homepage, so the owner should judge them by eye.

**R1.** Use `ReadingPage` in [reading-page.tsx](app/homepage/reading/reading-page.tsx), or `GuidePage` for a guide. The shared [layout](<app/(public)/layout.tsx>) adds the header and footer. You must not render them in a page. On a page shorter than the window, the footer must stay at the bottom of the window.

**R1a.** The text must be one column in the middle of the page, `40rem` wide, and the title must share its left edge. A guide has the other guides beside its text (R6), so it is `78rem` wide.

**R1b.** The blog is a row of cards inside the homepage's margins, not a column of text: three from 1024px, two from 768px, one below that, 10px apart. A card is one link and one filled box, `#111` and `#171717` under the pointer, with `4px` corners and no edge: a cover from side to side at 1.91 to 1, the date and topic, a title, one or two sentences, and the author with the reading time. The post shows the same date, topic, author and time, from the same fields. A post without a cover shows the logo there. Don't fill the empty places of a row. A topic has the same page, with "Blog" above its name.

**R1c.** A post is one column of `645px` for everything (`blog/post-page.tsx`): the date, the title, the author with a photo and the minutes to read, the table of contents, the text and the replays. The box of contents folds, and is open from the start. Leave `45px` above a section and around the box, `11px` below a heading and `22px` between paragraphs. From 1024px, "Blog / Topic" stands at the left edge of the page and stays in view, and a heading shows a link to itself under the pointer. A replay is `blog/replay.tsx`: the two versions above its picture, and a bar with its steps below. It plays only while at least half of it is in view, one at a time, and never by itself with reduced motion.

**R2.** Text must use `Prose` in [prose.tsx](app/homepage/reading/prose.tsx):

| Part                 | Value                                                             | From                                |
| -------------------- | ----------------------------------------------------------------- | ----------------------------------- |
| Page title           | The sizes of a section heading                                    | `SectionHeading`                    |
| Text under the title | The sizes of text under a section heading, at most `38rem` wide   | `SectionHeading`                    |
| `h2`                 | `serif`, 1.875rem / 1.12, with 3.5 then 4rem above                | `prose.tsx`                         |
| `h3`                 | 1.125rem / 1.5rem, weight 650, with 2.5rem above                  | `prose.tsx`                         |
| Body                 | 1.125rem / 1.75rem, `#c4c4c2`. Weight 400 is **new** at this size | `prose.tsx`                         |
| Width of a line      | At most `40rem`, about 75 characters                              | `SectionHeading`                    |
| Space between blocks | 1rem. **New**                                                     |                                     |
| Lists                | Discs or numbers in `#858585`, 0.5rem apart                       | Steps in `console-finding.tsx`      |
| Links                | Medium, `#ededeb`, always underlined                              | `Jump`                              |
| Code in a sentence   | Monospace, 0.95em. The tint behind it, white at 7%, is **new**    | `Command` in `console-settings.tsx` |

**R3.** Code must use `CodeBlock`: a `bg-card` box with a `0.625rem` corner, and a Copy button for commands and prompts. Long lines must scroll inside the box, and wrap below 640px. Mark a wrong or right line with `DIFF_LOOK`.

**R4.** Tables must use [table.tsx](app/homepage/reading/table.tsx): one card, a line between rows, numbers on the right. A table that doesn't fit a phone must scroll inside its card. The homepage has no table, so the card's row spacing is **new**.

**R5.** Pictures must fill the column, with a `0.625rem` corner and a 1px edge. If a picture needs a caption, put it in a bar above, as `Shot` does in `console-finding.tsx`.

**R6.** Guides must list each other: beside the text from 1024px, and after it below that. The current page is bright. Guides must list Docs first. This list is **new**, in the footer's type.

**R7.** Links between public pages must use `PublicLink` or `ActionLink` from [action-link.tsx](app/homepage/action-link.tsx), so the header stays in place and nothing reloads.

## Surfaces

**S1.** Corners must be one of these. The two lines of the top bar's menu button have `1px`.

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

**S3.** You must not put a card in a card. Split a card with a 1px line, as `features.css` does between a bug and its fix.

## Components

**P1.** Reuse these. You must not make a second version of one.

| Need                   | Copy                                                                                  | Notes                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Button on a page       | `PillButton` in `ui.tsx`                                                              | `3.75rem` high. Cream for the main action, dark for the other, `outline` over the hero |
| Button in the console  | `Button` in `console-parts.tsx`                                                       | `2.125rem` high, `2.5rem` below 1024px. `strong` is cream                              |
| Icon button            | `Filter` in `console-filter.tsx`                                                      | Needs `aria-label` and `data-tip`                                                      |
| Text link on a page    | `TextLink` in `action-link.tsx`                                                       | Bright text and an arrow                                                               |
| Link inside a sentence | `Jump` in `console-finding.tsx`                                                       | Always underlined                                                                      |
| Choose one of a few    | `Segmented` in `segmented.tsx`                                                        | The chosen one slides into place                                                       |
| Menu, choices, filters | `console-menu.tsx`, `console-filter.tsx`                                              | Chosen filters show as `Chips` under the header                                        |
| List of findings       | The finding rows in `console-demo.tsx`                                                | In the dashboard inbox, the workflow mark is at the right end of the row (D3a)         |
| Settings               | `Block`, `List`, `Row` in `console-rows.tsx`                                          |                                                                                        |
| Table of items         | `RunRow`, `Group` in `console-parts.tsx`                                              | One column template for every row. Two lines per row below 1024px                      |
| Replay of a bug        | `Replay` in `blog/replay.tsx`                                                         | Pictures of the real app. A pointer and a box show where to look                       |
| Steps of a replay      | The step list in `blog/replay.tsx`                                                    | The failing step is red                                                                |
| Code change            | `DIFF_LOOK` and `Counts` in `console-parts.tsx`                                       | A sign and a tint on each line                                                         |
| Status                 | `FindingStateMark` in `web/finding-state-mark.tsx`, `PullMark` in `console-parts.tsx` | For a finding, the workflow marks of D3a, on public pages too                          |
| Nothing to show        | `nothing` and `empty` in `console-demo.tsx`                                           | Says what is missing, and gives one next step                                          |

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

**W2.** [Homepage copy](app/homepage/content/site.ts) must show the finished product described in [ROADMAP.md](ROADMAP.md).

## Dashboard

**D1.** Colors, sizes, spacing and corners must come from the tokens in [web/style.css](web/style.css), and controls from `web/ui.tsx` or Kumo. `bun run lint` checks this.

**D2.** The dashboard must match the homepage console: font, cream main button, blue focus outline, menu corners, and neutral unread and urgent marks. Unread is a neutral dot next to the title, in a column that stays when the dot goes, and a brighter title. Each color token in [web/style.css](web/style.css) holds its light and its dark value, and people choose light, dark or system.

**D3.** The dashboard is inbox first. It must open on Findings with nothing open. From 1024px, the list is on the left and the finding on the right, with a 1px line between them. Opening a finding must leave the list where it was. With nothing open, the right side has a large `BugIcon` and the number of unread findings, the same number as beside Findings in the sidebar. Below 1024px, the list and the finding are separate screens. A row has two lines: title and workflow mark, then severity, page and age. Follow D3a in the inbox. A finding has its place in the list ("2 of 7") and the steps to its neighbors at the top right. Everything else a list can do is in its one filter menu, and what is on shows as chips.

**D3a. Findings inbox reference.** The layout measurements apply to the inbox list. Finding headers and search results share its severity and workflow marks. Keep the existing sidebar, detail pane, filter behavior, selection, and navigation. At the nominal 388px reference width, the header is 44px high and the single-title-line row is 64px high. Use a fixed 8px marker column, 8px column gaps, a 24px left title/header/metadata edge, and a 32px trailing column with 16px right inset. Internally the row has 12px vertical padding, a 20px title line, a 4px inter-line gap and a 16px metadata line. The title line uses 13px Inter; metadata and time use 12px Inter with tabular age. Keep the icon line and the title line centered together; align the age and metadata to the same baseline. Status icons have a 16px visual footprint in a 20px layout area, with optically consistent strokes. Use a plain full-row neutral selection fill and quiet 1px dividers; no selection rail, extra border, elevation, or animation. Use the token equivalents rather than copying mockup-specific colors or hardcoding reference dimensions. The reference geometry can expand for large text and narrow screens; keep fixed column alignment and no sideways overflow.

- **Severity:** a 12px square, 2×2 cells (5px each with a 2px gap at the reference). Fill bottom-left for low, both bottom cells for medium, those plus top-left for high, and all four for critical. Empty cells remain visibly muted, filled cells neutral, and the readable severity word always follows. Severity is not workflow progress.
- **Workflow:** align a single mark in the trailing column. Triage: neutral inbox/tray. Planned: neutral calendar. In progress: gold wrench, static (a person is working). Checking fix: gold verification spinner only while a fix check is pending. Fixed: green check. Invalid: red X. Duplicate: neutral chain link, never overlapping copy squares. Icons are semantic and subtle; use the shared dashboard icon set and avoid inventing new symbols for custom workflows. Custom states must retain their actual names and use the workflow category's neutral or completed/canceled fallback instead of inferring meaning from the name. Respect reduced motion by rendering the spinner static.
- **Labels:** the status mark must expose its exact workflow name on hover and keyboard focus, and to screen readers. In the inbox and search results, each workflow mark takes keyboard focus independently. Focusing it shows its label without opening or selecting the finding. A tooltip contains the name only, not a duplicate dot, glyph, explanatory badge, or colored background. On touch, make the text available without hover. Never change row selection or the status merely for reading a label. Preserve unread marks and existing keyboard and bulk-selection behavior.
- **Reference review:** compare the resulting pane to the approved geometry, then verify light/dark themes, narrow widths, long titles, status customizations, accessibility and reduced-motion behavior before considering the design shipped. Keep the state name visible next to the mark in headers.

**D4.** The sidebar must have a workspace menu that holds Settings, and round search and new-run buttons. Keep the current collapsible group and its label when changing a content view. The main content must sit in a rounded panel on a darker frame (`--console-backdrop`). Phones have no frame, and a tab bar instead of the sidebar.

**D5.** Search must be its own page, opened by the round search button and by `/`. Its field is one line across the top of the panel, without a box. Under it are the type filters, and one filter menu on the right, as in Findings (D3). Results are grouped by type in the rows of the findings list, with the matching words marked. Before anyone types, there is nothing under the filters. The text cursor shows focus in the field. When someone gets there with a key, the line under it is also the 2px blue of A1.

**D6.** Lengths in the dashboard are multiples of `--u`, the size the homepage gives one `rem` in the same window. Text uses `--text-console`, `--text-menu`, `--text-title`, `--text-page` or `--text-answer`, and `--text-xs` for a label. Corners use the `--radius-*` tokens. Buttons, menus, selects and inputs come from `web/arc`, and icons from [web/icons.tsx](web/icons.tsx).

**D7.** A window in the dashboard is a [`DialogFrame`](#shared-components), and a panel that closes with an X, as in Reviews, uses the same `CloseButton`. Two windows draw their own heading: search ([web/palette.tsx](web/palette.tsx)), which has only its field, and the Settings sheet on phones ([web/app.tsx](web/app.tsx)), which closes with the word "Close". If a window needs a look that `DialogFrame` doesn't have, add it there for every window. Details about one value, such as a run's cost, open beside it in a `Popover` with `preview` ([web/arc/popover.tsx](web/arc/popover.tsx)): short on hover and keyboard focus, and all of it on a press.

**D8.** A window's own padding is the only space above and below what it shows: its first and last items must add none. Help text under a field must be `.hint` or the `description` of a Kumo field, which look the same. Field labels must use `--font-weight-medium`.

### Shared components

Each has a folder with its code, its styles and an example.

<!-- components: written by scripts/check-design.mjs -->

| Component                              | For                                                                       | Example                                                  |
| -------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------- |
| [`DialogFrame`](web/dialog/dialog.tsx) | Every window: its title, its close button, what it shows and its actions. | [`/design?screen=dialog`](web/dialog/dialog.example.tsx) |
| [`CloseButton`](web/dialog/dialog.tsx) | The small X of every window and panel. Name what it closes in aria-label. | [`/design?screen=dialog`](web/dialog/dialog.example.tsx) |

<!-- /components -->

### Runs and Reviews

**D9. Lists.** Put a compact heading above a full-width table. When views share a page, underline the active tab and put the count beside its label where it helps people choose a view. Keep search, scope, filters and any refresh action in one toolbar. Align the heading, search field and first column. Use one column layout across groups, including rows with missing values (L6–L8). Use the dashboard type scale and icons (D6). Pair status and severity marks with readable labels. Keep routine completion quiet.

**D10. Navigation.** Give the row title and any pull request separate links. People must be able to open either in a new tab. Preserve native scrolling and browser history. On phones, keep the title, state and outcome together as columns wrap or stack. Give the detail screen a way back to the same filtered list and scroll position.

**D11. Details.** On individual runs, use the same fixed-width icon and severity word in the list, filter and open report. Use a danger circle for critical, a warning triangle for high, an information circle for medium and a circled minus for low. Keep the title, state and supporting facts close together. Lead with the finding or change. Show evidence only when available. Label comparisons, keep logs collapsed and omit empty sections and their controls. Show decision actions only when the item’s state and the person’s permissions allow them.

These examples illustrate the patterns. Use the fields and actions the product supports.

- **Runs history.** Group runs by day under Run, Project, Type, Status, Outcome, Duration and Started. A checkout verification can have status “Completed” and outcome “Bug still present”. For a failed run, show the saved stop reason when there is no result. Use a dash if neither is available. Keep type, status and outcome independently filterable. Align durations and start times across days.
- **Run detail.** Put status beside the run title, with timing and cost below. Keep “Run again” secondary. Use Findings, Activity, Logs and Details tabs. Keep Logs available even when there are no findings. Show a lone finding directly. For several, keep the list beside the selected finding on desktop. At ten findings, add search and a severity filter. Link repeated requests to their individual records. A cart bug might have paired screenshots or a recording, followed by reproduction steps.
- **Reviews queue.** Align Pull request, Author, Evidence and Opened. A draft pull request can have a video, a before-and-after comparison or missing evidence. Keep its title link separate from its pull request number.
- **Review detail.** For a duplicate charge, compare payment history before and after the fix when both captures are available. Put the summary, steps, commit, target branch and pull request link in the details panel. Keep navigation between reviews separate from decisions such as “Request changes” and “Mark ready”.

**Check the result.** At the [checklist](#checklist) widths, measure title edges and compare each column with its heading across groups, long names, missing values and selection changes. Check that the document’s scroll width fits its client width. Tab to the title and pull request separately and verify each destination. Open a detail with Enter and return with Back. Verify the selected tab, filters, focus and scroll position. Repeat with and without evidence and decision permissions. Check that hidden controls leave no gaps or keyboard stops.

## Do and don't

| Do                                                                           | Don't                                                                                                               |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `text-danger` on "Charged twice", because it failed (`console-finding.tsx`)  | Color 86 squares blue and gold and explain them in a legend                                                         |
| List findings by title, with severity and page under it (`console-demo.tsx`) | Make people hover over a shape to learn what it is, except for workflow marks in the inbox and search results (D3a) |
| Use `Section` and `SectionHeading` on a new page (`faq.tsx`)                 | Start a CSS module with its own colors                                                                              |
| `text-[max(0.875rem,12px)]` for a small label (`pricing.tsx`)                | `text-[0.875rem]` alone, which is 11.4px on a small laptop                                                          |
| One title edge, with a column for the unread dot (`finding-list.tsx`)        | Push an unread title over to make room for its dot                                                                  |

## Where today's code differs

Don't copy these. Fix them when you next work on the file.

- The homepage and console use about 70 grays. The tables above are the ones to use. The nearest listed gray replaces the rest, such as `#8a8a8a`, `#9a9a9a`, `#dcdcda`, and `#b4b4b2` outside the top bar.
- Some small text is too dark for A2: group counts (`#767676`, `console-parts.tsx`).

## Checklist

Every pull request that changes what people see must show screenshots at 390 and 1440px wide, next to the homepage or console part it follows.

Check these before you open it. Mention only a "no", with the reason:

- Does every color, size, corner and shadow come from this guide?
- Does it reuse existing components?
- Does it work by keyboard, with reduced motion, and without sideways scroll at 320px?
- Do titles keep their left edge in every state, and do repeated rows share a column/baseline template?
- Do spacing, type hierarchy and icon alignment follow the reference scale? Did we remove unnecessary decoration rather than adding it?
- Is every sentence needed and true?
