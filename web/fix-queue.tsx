import type { ReactNode } from "react";
import type { Review } from "../src/reviews.ts";
import { reviewPath } from "../src/review-route.ts";
import { Button } from "./arc/button.tsx";
import { SearchField } from "./arc/field.tsx";
import { Menu } from "./arc/menu.tsx";
import { findingAge } from "./finding-list.tsx";
import {
  DraftPullIcon,
  FilterIcon,
  OpenPullIcon,
  MoveDownIcon,
} from "./icons.tsx";
import { SeverityMark } from "./severity-mark.tsx";

export const allFixes = { search: "", status: "", severity: "" };
type Filters = typeof allFixes;
const levels = ["critical", "high", "medium", "low"] as const;
const status = (item: Review) => (item.draft ? "Draft" : "Open");

export function matchesFix(item: Review, filters: Filters) {
  return (
    (!filters.status || filters.status === status(item)) &&
    (!filters.severity || filters.severity === item.publication?.severity) &&
    [item.title, item.publication?.project, "#" + item.id].some((text) =>
      text?.toLowerCase().includes(filters.search.trim().toLowerCase()),
    )
  );
}

export function FixToolbar({
  children,
  filters,
  change,
}: {
  children: ReactNode;
  filters: Filters;
  change: (value: Filters) => void;
}) {
  return (
    <div className="fix-toolbar">
      <SearchField
        label="Search fixes"
        placeholder="Search fixes"
        value={filters.search}
        onValueChange={(search) => change({ ...filters, search })}
      />
      {children}
      <Menu>
        <Menu.Trigger render={<Button icon={<FilterIcon />}>Filter</Button>} />
        <Menu.Content align="end">
          <Menu.RadioGroup
            value={filters.status}
            onValueChange={(status) => change({ ...filters, status })}
          >
            <Menu.RadioItem value="">All statuses</Menu.RadioItem>
            <Menu.RadioItem value="Draft">Draft</Menu.RadioItem>
            <Menu.RadioItem value="Open">Open</Menu.RadioItem>
          </Menu.RadioGroup>
          <Menu.Separator />
          <Menu.RadioGroup
            value={filters.severity}
            onValueChange={(severity) => change({ ...filters, severity })}
          >
            <Menu.RadioItem value="">All severities</Menu.RadioItem>
            {levels.map((level) => (
              <Menu.RadioItem key={level} value={level}>
                <SeverityMark level={level} />
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
        </Menu.Content>
      </Menu>
      {(filters.status || filters.severity) && (
        <div className="fix-filters">
          {filters.status && (
            <Button
              size="sm"
              aria-label="Clear status filter"
              onClick={() => change({ ...filters, status: "" })}
            >
              {filters.status} ×
            </Button>
          )}
          {filters.severity && (
            <Button
              size="sm"
              aria-label="Clear severity filter"
              onClick={() => change({ ...filters, severity: "" })}
            >
              {filters.severity} ×
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export function FixQueue({
  newestFirst,
  fixes,
  repository,
  select,
}: {
  newestFirst: boolean;
  fixes: Review[];
  repository: string;
  select: (id: string) => void;
}) {
  return (
    <>
      <div className="review-row review-columns">
        <span>Fix</span>
        <span>Project</span>
        <span>Severity</span>
        <span>PR</span>
        <span>Status</span>
        <span>
          Opened{newestFirst && <MoveDownIcon aria-label="Newest first" />}
        </span>
      </div>
      {fixes.map((item) => (
        <div key={item.id} className="review-row">
          <a
            className="review-link"
            data-review-id={item.id}
            href={reviewPath(repository, item.id)}
            onClick={(event) => {
              if (
                event.button ||
                event.metaKey ||
                event.ctrlKey ||
                event.altKey ||
                event.shiftKey
              )
                return;
              event.preventDefault();
              select(item.id);
            }}
          >
            {item.title}
          </a>
          <span>{item.publication?.project || "—"}</span>
          <span>
            {item.publication?.severity ? (
              <SeverityMark level={item.publication.severity} />
            ) : (
              "—"
            )}
          </span>
          <a
            href={item.url}
            target="_blank"
            rel="noreferrer"
            aria-label={`Open in GitHub, pull request #${item.id}`}
          >
            #{item.id}
          </a>
          <span className="pull-state" data-pull={status(item)}>
            {item.draft ? <DraftPullIcon /> : <OpenPullIcon />}
            {status(item)}
          </span>
          <span
            title={item.createdAt && new Date(item.createdAt).toLocaleString()}
          >
            {item.createdAt ? findingAge(item.createdAt) + " ago" : "—"}
          </span>
        </div>
      ))}
    </>
  );
}
