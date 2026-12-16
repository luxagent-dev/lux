import { summaryDays } from "../../src/summary-days.ts";
import { ledgerChart, monthSpend } from "../../web/home-ledger.ts";
import { date } from "../../web/model.ts";
import { spendMeterFill } from "../../web/spend-meter.ts";
import { demoUsage } from "./demo-usage.ts";
import type { DemoClock } from "./demo-server.ts";

// Runs in the homepage's static copy of the demo before its first paint. The
// copy was saved on another day, perhaps in another time zone; this redraws
// the 30-day charts and the month's spend as the dashboard will draw them
// for this visitor, with the same code.
export function redraw(clock: DemoClock) {
  const shift = Date.now() - clock.now;
  const at = (value: string) =>
    new Date(Date.parse(value) + shift).toISOString();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const { days } = summaryDays(
    clock.bugs.map((bug) => ({
      ...bug,
      created: at(bug.created),
      ended: bug.ended && at(bug.ended),
    })),
    clock.runStarts.map(at),
    timeZone,
  );
  const chart = ledgerChart(days);
  const marked = (name: string) =>
    Array.from(
      document.querySelectorAll<HTMLElement>(`[data-ledger="${name}"]`),
    );
  for (const line of marked("line")) line.setAttribute("d", chart.line);
  for (const series of ["found", "fixed", "runs"] as const)
    marked(series).forEach((bar, index) => {
      bar.style.height = chart.bars[index]?.[series] ?? "0%";
      // An empty day draws a tick instead of a bar.
      const day = days[index];
      const [mark, empty] =
        series === "runs"
          ? [bar, !day?.runs]
          : [bar.closest(".home-mirror-day"), !(day?.found || day?.fixed)];
      mark?.toggleAttribute("data-empty", empty);
    });
  for (const label of marked("run-date"))
    label.textContent = date(at(label.dataset.at!));
  for (const label of marked("first-day")) label.textContent = chart.firstDay;
  for (const total of ["found", "fixed", "runs"] as const)
    for (const figure of marked(`${total}-total`))
      figure.textContent = String(chart[total]);

  const meter = marked("spend")[0]?.firstElementChild;
  if (!meter) return;
  const { spent, limit, value } = monthSpend(
    demoUsage(
      clock.runs.map((run) => ({
        ...run,
        createdAt: at(run.createdAt),
        completedAt: run.completedAt && at(run.completedAt),
      })),
      clock.limits,
    ),
  );
  const { percent, level } = spendMeterFill(spent, limit);
  meter.setAttribute("data-spend", level);
  const [text, track] = Array.from(meter.children);
  const amount = text?.lastElementChild;
  if (amount) amount.textContent = value;
  const fill = track?.firstElementChild;
  if (fill instanceof HTMLElement) fill.style.width = `${percent}%`;
}
