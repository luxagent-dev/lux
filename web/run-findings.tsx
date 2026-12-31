import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "@cloudflare/kumo/components/link";
import type { Finding } from "../src/domain.ts";
import { Button } from "./arc/button.tsx";
import { SearchField } from "./arc/field.tsx";
import { Menu } from "./arc/menu.tsx";
import {
  AlertCircleIcon,
  WarningIcon,
  InfoIcon,
  MinusCircleIcon,
  FilterIcon,
} from "./icons.tsx";
import { findingHref } from "./finding-address.ts";

const levels = ["critical", "high", "medium", "low"] as const;
const marks = {
  critical: AlertCircleIcon,
  high: WarningIcon,
  medium: InfoIcon,
  low: MinusCircleIcon,
};

export function RunSeverity({ level }: { level: Finding["severity"] }) {
  const Icon = marks[level];
  const name = level.charAt(0).toUpperCase() + level.slice(1);
  return (
    <span
      className="severity-mark"
      data-run-severity={level}
      role="img"
      aria-label={`${name} severity`}
    >
      <Icon />
      {name}
    </span>
  );
}

const phone = () => window.matchMedia("(max-width: 1023px)").matches;

export function RunFindings({
  findings,
  selectedId,
  select,
  children,
}: {
  findings: Finding[];
  selectedId: string;
  select: (id: string) => void;
  children: (finding: Finding) => ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [level, setLevel] = useState<Finding["severity"] | "">("");
  const list = useRef<HTMLElement>(null);
  const panel = useRef<HTMLElement>(null);
  const previous = useRef(selectedId);
  const multiple = findings.length > 1;
  const searchable = findings.length >= 10;
  const matches = findings
    .filter(
      (f) =>
        !searchable ||
        ((!level || f.severity === level) &&
          f.title.toLowerCase().includes(query.trim().toLowerCase())),
    )
    .sort(
      (a, b) =>
        Number(!!b.regressionOf) - Number(!!a.regressionOf) ||
        levels.indexOf(a.severity) - levels.indexOf(b.severity),
    );
  const selected = matches.find((f) => f.id === selectedId) ?? matches[0];
  const open = !!selectedId && selected?.id === selectedId;
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = selectedId;
    if (!multiple) return;
    if (!phone()) {
      if (before === selectedId && selectedId)
        list.current
          ?.querySelector('[aria-current="true"]')
          ?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (before === selectedId) return;
    if (open) {
      panel.current?.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    } else if (before) {
      const row = Array.from(
        list.current?.querySelectorAll<HTMLElement>("[data-finding-id]") ?? [],
      ).find((item) => item.dataset.findingId === before);
      row?.focus({ preventScroll: true });
      window.scrollTo(0, history.state?.runListTop ?? 0);
    }
  }, [selectedId, multiple, open]);
  if (!multiple)
    return selected ? (
      <section className="finding-reports" aria-label="Bugs found">
        {children(selected)}
      </section>
    ) : null;
  return (
    <div className="run-findings-workspace" data-open={open || undefined}>
      <nav ref={list} className="run-findings-list" aria-label="Run findings">
        {searchable ? (
          <div className="run-finding-filters">
            <SearchField
              label="Search findings"
              placeholder="Search findings"
              value={query}
              onValueChange={setQuery}
            />
            <Menu>
              <Menu.Trigger
                render={
                  <Button
                    shape="square"
                    aria-label="Filter by severity"
                    icon={<FilterIcon />}
                  />
                }
              />
              <Menu.Content align="end">
                <Menu.RadioGroup
                  value={level}
                  onValueChange={(value) =>
                    setLevel(levels.find((item) => item === value) ?? "")
                  }
                >
                  <Menu.RadioItem value="">All severities</Menu.RadioItem>
                  {levels.map((value) => (
                    <Menu.RadioItem key={value} value={value}>
                      <RunSeverity level={value} />
                    </Menu.RadioItem>
                  ))}
                </Menu.RadioGroup>
              </Menu.Content>
            </Menu>
            {level ? (
              <Button
                size="sm"
                aria-label="Clear severity filter"
                onClick={() => setLevel("")}
              >
                <RunSeverity level={level} /> ×
              </Button>
            ) : null}
          </div>
        ) : null}
        {matches.map((finding) => (
          <Link
            key={finding.id}
            className="run-finding-option"
            data-finding-id={finding.id}
            href={findingHref(finding.id)}
            aria-current={selected?.id === finding.id ? "true" : undefined}
            onClick={(event) => {
              if (
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              )
                return;
              event.preventDefault();
              if (selectedId === finding.id) return;
              if (phone())
                history.replaceState(
                  { ...history.state, runListTop: window.scrollY },
                  "",
                );
              history.pushState(
                { ...history.state, runFinding: finding.id },
                "",
              );
              select(finding.id);
            }}
          >
            <span>{finding.title}</span>
            <span className="run-row-facts">
              <RunSeverity level={finding.severity} />
              {finding.status === "duplicate"
                ? finding.regressionOf
                  ? "Reopened"
                  : "Known"
                : ["candidate", "unresolved"].includes(finding.status)
                  ? "Not checked"
                  : null}
            </span>
          </Link>
        ))}
        {!matches.length ? <p role="status">No matching findings</p> : null}
      </nav>
      {selected ? (
        <section
          className="run-finding-detail"
          ref={panel}
          tabIndex={-1}
          key={selected.id}
          data-finding-id={selected.id}
          aria-label="Selected finding"
        >
          <Button
            className="run-list-back"
            variant="ghost"
            onClick={() =>
              history.state?.runFinding === selected.id
                ? history.back()
                : select("")
            }
          >
            Back to findings
          </Button>
          {children(selected)}
        </section>
      ) : null}
    </div>
  );
}
