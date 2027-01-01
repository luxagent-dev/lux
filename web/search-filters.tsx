import { ReadError, readFailure } from "./read-error.tsx";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import {
  datePeriodLabels,
  findingDateInputSchema,
  type FindingDates,
} from "../src/finding-dates.ts";
import { Button } from "./arc/button.tsx";
import { Menu } from "./arc/menu.tsx";
import { severityLabels, type FilterChip } from "./filter-chips.tsx";
import { FindingDateFields } from "./finding-date-fields.tsx";
import { FilterIcon } from "./icons.tsx";
import type { FindingQueue, RequestFn } from "./model.ts";
import {
  chooseFilter,
  runStatuses,
  type RunStatus,
  type Search,
  type SearchFilters,
} from "./search-address.ts";
import { ControlTooltip } from "./ui.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";

type Labels = Record<string, string>;
type Names = {
  project: Labels;
  state: Labels;
  assignee: Labels;
  tag: Labels;
};

/** What this workspace has to filter by, read when it is first needed. */
export function useFilterNames(request: RequestFn, filters: SearchFilters) {
  const [names, setNames] = useState<Names>();
  const [failure, setFailure] = useState<ReturnType<typeof readFailure>>();
  const [pending, setPending] = useState(false);
  const asked = useRef(false);
  const load = useCallback(() => {
    if (asked.current) return;
    asked.current = true;
    setPending(true);
    void Promise.all([
      request<FindingQueue>("/api/findings/search", "POST", {
        pageSize: 1,
        snooze: "all",
        includeClosed: true,
      }),
      request<{ members: { userId: string; email: string; role: string }[] }>(
        "/api/findings/team",
      ),
    ]).then(
      ([queue, team]) => {
        setPending(false);
        setFailure(undefined);
        setNames({
          project: Object.fromEntries(
            (queue.projects ?? []).map((item) => [item.id, item.name]),
          ),
          state: Object.fromEntries(
            queue.workflow.map((item) => [item.key, item.name]),
          ),
          assignee: {
            unassigned: "Unassigned",
            ...Object.fromEntries(
              team.members.map((member) => [
                member.userId,
                member.role === "owner"
                  ? "Workspace owner"
                  : member.email || member.userId,
              ]),
            ),
          },
          tag: Object.fromEntries(queue.tags.map((tag) => [tag, tag])),
        });
      },
      (cause: unknown) => {
        // Opening the menu again asks again.
        asked.current = false;
        setPending(false);
        const error = readFailure(cause);
        setFailure(
          error.status === 403
            ? error
            : { ...error, message: "Some filters could not be loaded." },
        );
      },
    );
  }, [request]);
  // A chip from the address names a record this page has not read yet.
  const unnamed = !!(filters.project || filters.state || filters.assignee);
  useEffect(() => {
    if (unnamed) load();
  }, [unnamed, load]);
  return { names, failure, pending, load };
}

export function searchChips(
  search: Search,
  names: Names | undefined,
  change: (next: Search) => void,
): FilterChip[] {
  const { project, severity, state, assignee, tag, dates, status } =
    search.filters;
  const chip = (key: keyof SearchFilters, kind: string, text?: string) =>
    text
      ? [
          {
            key,
            text,
            name: `Remove ${kind} filter: ${text}`,
            off: () => change(chooseFilter(search, key, undefined)),
          },
        ]
      : [];
  const created =
    dates?.createdPeriod === "custom"
      ? `${dates.createdFrom || "Any time"} to ${dates.createdTo || "now"}`
      : dates && datePeriodLabels[dates.createdPeriod];
  return [
    ...chip(
      "project",
      "project",
      project && (names?.project[project] ?? "Project"),
    ),
    ...chip(
      "severity",
      "severity",
      severity && severityLabels[severity as keyof typeof severityLabels],
    ),
    ...chip("state", "state", state && (names?.state[state] ?? state)),
    ...chip(
      "assignee",
      "assignee",
      assignee && (names?.assignee[assignee] ?? "Assignee"),
    ),
    ...chip("tag", "tag", tag),
    ...chip("dates", "date", created && `Created: ${created}`),
    ...chip("status", "status", status && runStatuses[status].label),
  ];
}

function Choices({
  label,
  any,
  value = "",
  options,
  choose,
}: {
  label: string;
  any: string;
  value?: string;
  options: Labels;
  choose: (value: string | undefined) => void;
}) {
  return (
    <Menu.Sub label={label} value={value ? (options[value] ?? value) : any}>
      <Menu.RadioGroup
        value={value}
        onValueChange={(next) => choose(String(next) || undefined)}
      >
        {Object.entries({ "": any, ...options }).map(([key, name]) => (
          <Menu.RadioItem key={key} value={key}>
            <span className="arc-item-text">{name}</span>
          </Menu.RadioItem>
        ))}
      </Menu.RadioGroup>
    </Menu.Sub>
  );
}

const { all: anyTime, custom: customRange, ...periods } = datePeriodLabels;
const { "": anySeverity, ...severities } = severityLabels;

/** The filters that the chosen type has, in one menu. */
export function SearchFilterMenu({
  search,
  change,
  names,
  failure,
  pending,
  load,
  trigger,
}: {
  search: Search;
  change: (next: Search) => void;
  names?: Names;
  failure?: ReturnType<typeof readFailure>;
  pending: boolean;
  load: () => void;
  trigger: RefObject<HTMLButtonElement | null>;
}) {
  const [range, setRange] = useState<FindingDates>();
  const { type, filters } = search;
  const { dates } = filters;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const set = <K extends keyof SearchFilters>(
    key: K,
    value: SearchFilters[K],
  ) => change(chooseFilter(search, key, value));
  const close = () => {
    setRange(undefined);
    requestAnimationFrame(() => trigger.current?.focus());
  };
  const has = (options?: Labels) => !!options && Object.keys(options).length;
  return (
    <>
      <Menu
        onOpenChange={(open) => {
          if (open) load();
        }}
      >
        <ControlTooltip label="Filter" portal placement="below">
          <Menu.Trigger
            render={
              <Button
                ref={trigger}
                variant="ghost"
                shape="square"
                className="frame-action"
                aria-label="Filter"
                onPointerEnter={load}
                icon={<FilterIcon size={17} />}
              />
            }
          />
        </ControlTooltip>
        <Menu.Content align="end" className="finding-filter-menu">
          <Choices
            label="Project"
            any="All projects"
            value={filters.project}
            options={names?.project ?? {}}
            choose={(value) => set("project", value)}
          />
          {type === "all" || type === "finding" ? (
            <>
              <Menu.Separator />
              <Menu.Group>
                {type === "all" ? <Menu.Label>Findings only</Menu.Label> : null}
                <Choices
                  label="Severity"
                  any={anySeverity}
                  value={filters.severity}
                  options={severities}
                  choose={(value) => set("severity", value)}
                />
                <Choices
                  label="State"
                  any="All states"
                  value={filters.state}
                  options={names?.state ?? {}}
                  choose={(value) => set("state", value)}
                />
                <Choices
                  label="Assignee"
                  any="Anyone"
                  value={filters.assignee}
                  options={names?.assignee ?? {}}
                  choose={(value) => set("assignee", value)}
                />
                {has(names?.tag) || filters.tag ? (
                  <Choices
                    label="Tag"
                    any="Any tag"
                    value={filters.tag}
                    options={names?.tag ?? {}}
                    choose={(value) => set("tag", value)}
                  />
                ) : null}
                <Menu.Sub
                  label="Created"
                  value={datePeriodLabels[dates?.createdPeriod ?? "all"]}
                >
                  <Menu.RadioGroup
                    value={dates?.createdPeriod ?? "all"}
                    onValueChange={(value) => {
                      // Its fields open below, also to change a chosen range.
                      if (value === "custom") return;
                      set(
                        "dates",
                        value === "all"
                          ? undefined
                          : {
                              createdPeriod:
                                value as FindingDates["createdPeriod"],
                              timeZone,
                            },
                      );
                    }}
                  >
                    {Object.entries({ all: anyTime, ...periods }).map(
                      ([key, name]) => (
                        <Menu.RadioItem key={key} value={key}>
                          {name}
                        </Menu.RadioItem>
                      ),
                    )}
                    <Menu.RadioItem
                      value="custom"
                      onClick={() =>
                        setRange(
                          dates?.createdPeriod === "custom"
                            ? dates
                            : { createdPeriod: "custom", timeZone },
                        )
                      }
                    >
                      {customRange}…
                    </Menu.RadioItem>
                  </Menu.RadioGroup>
                </Menu.Sub>
              </Menu.Group>
            </>
          ) : null}
          {type === "all" || type === "run" ? (
            <>
              <Menu.Separator />
              <Menu.Group>
                {type === "all" ? <Menu.Label>Runs only</Menu.Label> : null}
                <Choices
                  label="Status"
                  any="Any status"
                  value={filters.status}
                  options={Object.fromEntries(
                    Object.entries(runStatuses).map(([key, { label }]) => [
                      key,
                      label,
                    ]),
                  )}
                  choose={(value) =>
                    set("status", value as RunStatus | undefined)
                  }
                />
              </Menu.Group>
            </>
          ) : null}
          {failure ? (
            <ReadError menu {...failure} pending={pending} retry={load} />
          ) : null}
        </Menu.Content>
      </Menu>
      <Dialog.Root
        open={!!range}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        {range ? (
          <DialogFrame
            id="search-dates"
            title="Filter by date"
            onClose={close}
            footer={
              <>
                <Button variant="secondary" onClick={close}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  disabled={!findingDateInputSchema.safeParse(range).success}
                  onClick={() => {
                    set(
                      "dates",
                      range.createdPeriod === "all" ? undefined : range,
                    );
                    close();
                  }}
                >
                  Apply
                </Button>
              </>
            }
          >
            <FindingDateFields value={range} change={setRange} />
          </DialogFrame>
        ) : null}
      </Dialog.Root>
    </>
  );
}
