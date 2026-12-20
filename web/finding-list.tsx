import type { CSSProperties, ReactNode } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { CheckIcon, DownIcon, UserPlusIcon, MoreIcon } from "./icons.tsx";
import { ControlTooltip } from "./ui.tsx";
import { failureSurface } from "../src/finding-reading.ts";
import { isFindingSnoozed } from "../src/finding-snooze-status.ts";
import { date, type FindingQueue, type FindingQueueItem } from "./model.ts";

type WorkflowState = FindingQueue["workflow"][number];

// Findings marked fixed whose check has not settled. They leave their workflow
// group until Lux confirms or rejects the fix.
const CHECKING_FIX = {
  key: "checking-fix",
  name: "Checking fix",
  category: "open" as const,
};
const checkingFix = (item: FindingQueueItem) =>
  !!item.fixRequest && !item.fixRequest.settledAt;

// "2h", "3d", "5w": enough to compare rows. The exact time is in the tooltip.
export function findingAge(value: string, now = Date.now()) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(value)) / 60000));
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days}d`;
  const weeks = Math.floor(days / 7);
  if (weeks < 9) return `${weeks}w`;
  return `${Math.floor(days / 30)}mo`;
}

// Open states draw a ring that fills as work moves through the workflow, so
// the list reads left to right without a legend. Done and closed states differ.
export function FindingStateMark({
  state,
  workflow,
}: {
  state?: WorkflowState;
  workflow: FindingQueue["workflow"];
}) {
  if (state?.key === CHECKING_FIX.key)
    return <span className="finding-state-mark" data-category="checking" />;
  if (state?.category === "done")
    return (
      <span className="finding-state-mark" data-category="done">
        <CheckIcon size={12} />
      </span>
    );
  const open = workflow.filter((item) => item.category === "open");
  const index = state ? open.findIndex((item) => item.key === state.key) : 0;
  const progress =
    state?.category === "canceled" || open.length < 2
      ? 0
      : Math.max(0, index) / (open.length - 1);
  const ring: CSSProperties & { "--progress": string } = {
    "--progress": `${Math.round(progress * 100)}%`,
  };
  return (
    <span
      className="finding-state-mark"
      data-category={state?.category || "open"}
      data-first={index <= 0 || undefined}
      style={ring}
    />
  );
}

function Initial({ name }: { name: string }) {
  return (
    <span
      className="finding-assignee"
      role="img"
      title={name}
      aria-label={name}
    >
      {name.trim().charAt(0).toUpperCase() || "?"}
    </span>
  );
}

export function FindingList({
  items,
  workflow,
  assignees,
  expanded,
  selection,
  actions,
}: {
  items: FindingQueueItem[];
  workflow: FindingQueue["workflow"];
  assignees: Record<string, string>;
  expanded: boolean;
  selection?: (item: FindingQueueItem) => ReactNode;
  actions: {
    assign: (
      item: FindingQueueItem,
      event: { currentTarget: HTMLElement },
    ) => void;
    manage: (
      item: FindingQueueItem,
      event: { currentTarget: HTMLElement },
    ) => void;
    // Present only where the reader can start fix checks.
    markFixed?: (item: FindingQueueItem) => void;
    disabled: boolean;
  };
}) {
  const groups = new Map<string, FindingQueueItem[]>();
  for (const item of items) {
    const key = checkingFix(item)
      ? CHECKING_FIX.key
      : item.queueState || "triage";
    groups.set(key, [...(groups.get(key) || []), item]);
  }
  const open = workflow.filter(
    (state) => state.category === "open" && groups.has(state.key),
  );
  const unknown = [...groups.keys()]
    .filter(
      (key) =>
        key !== CHECKING_FIX.key &&
        !workflow.some((state) => state.key === key),
    )
    .map((key) => ({ key, name: key, category: "open" as const }));
  const ordered = [
    ...open,
    ...unknown,
    ...(groups.has(CHECKING_FIX.key) ? [CHECKING_FIX] : []),
    ...workflow.filter(
      (state) => state.category !== "open" && groups.has(state.key),
    ),
  ];
  return (
    <div className="finding-list">
      {ordered.map((state) => {
        const rows = groups.get(state.key)!;
        return (
          <details
            key={state.key}
            className="finding-list-group"
            data-state={state.key}
            data-category={state.category}
            open={expanded || state.category === "open" || ordered.length === 1}
          >
            <summary>
              <DownIcon size={14} className="finding-list-chevron" />
              <FindingStateMark state={state} workflow={workflow} />
              <h3>{state.name}</h3>
              <span className="finding-list-count">{rows.length}</span>
            </summary>
            <ul>
              {rows.map((item) => {
                const target = failureSurface(item.surface);
                const path = (() => {
                  try {
                    return new URL(item.surface).pathname;
                  } catch {
                    return target.label;
                  }
                })();
                const tags = item.tags || [];
                const assignee = item.assigneeId
                  ? assignees[item.assigneeId] || item.assigneeId
                  : "";
                const priority = item.priority || "normal";
                return (
                  <li
                    key={item.id}
                    className="finding-list-row"
                    data-finding-id={item.id}
                    data-read={!!item.readAt}
                    data-closed={state.category !== "open" || undefined}
                  >
                    {selection ? (
                      <span className="finding-list-select">
                        {selection(item)}
                      </span>
                    ) : (
                      <FindingStateMark state={state} workflow={workflow} />
                    )}
                    <div className="finding-list-title">
                      {!item.readAt ? (
                        <span
                          className="unread-dot"
                          role="img"
                          aria-label="Unread"
                        />
                      ) : null}
                      <a href={`#finding/${item.id}`}>{item.title}</a>
                      <span className="finding-list-path">{path}</span>
                      {isFindingSnoozed(item) ? (
                        <span className="finding-list-path">
                          Snoozed until {date(item.snoozedUntil!)}
                        </span>
                      ) : null}
                    </div>
                    <div className="finding-list-meta">
                      <span className="finding-list-tags">
                        {tags.length ? (
                          <>
                            <span className="finding-tag">{tags[0]}</span>
                            {tags.length > 1 ? (
                              <span
                                className="finding-list-more"
                                title={tags.slice(1).join(", ")}
                              >
                                +{tags.length - 1}
                              </span>
                            ) : null}
                          </>
                        ) : null}
                      </span>
                      <span
                        className="finding-list-priority"
                        data-priority={priority}
                      >
                        {priority === "urgent"
                          ? "Urgent"
                          : priority === "high"
                            ? "High"
                            : ""}
                      </span>
                      {assignee ? (
                        <Initial name={assignee} />
                      ) : (
                        <span
                          className="finding-assignee"
                          data-empty
                          role="img"
                          aria-label="Unassigned"
                          title="Unassigned"
                        />
                      )}
                      <time
                        className="finding-list-age"
                        dateTime={item.createdAt}
                        title={date(item.createdAt)}
                      >
                        {findingAge(item.createdAt)}
                      </time>
                    </div>
                    <div className="finding-list-actions">
                      {actions.markFixed &&
                      state.category === "open" &&
                      state.key !== CHECKING_FIX.key &&
                      !item.duplicateOf &&
                      !item.pullRequest &&
                      ["confirmed", "suspected"].includes(item.status) ? (
                        <ControlTooltip label="Mark fixed">
                          <Button
                            variant="secondary"
                            size="sm"
                            icon={<CheckIcon size={14} />}
                            aria-label={`Mark fixed: ${item.title}`}
                            disabled={actions.disabled}
                            onClick={() => actions.markFixed!(item)}
                          >
                            <span className="finding-list-action-label">
                              Mark fixed
                            </span>
                          </Button>
                        </ControlTooltip>
                      ) : null}
                      <ControlTooltip label="Assign">
                        <Button
                          variant="secondary"
                          size="sm"
                          icon={<UserPlusIcon size={14} />}
                          aria-label={`Assign ${item.title}`}
                          disabled={actions.disabled}
                          onClick={(event) => actions.assign(item, event)}
                        >
                          <span className="finding-list-action-label">
                            Assign
                          </span>
                        </Button>
                      </ControlTooltip>
                      <ControlTooltip label="Manage">
                        <Button
                          variant="secondary"
                          size="sm"
                          icon={<MoreIcon size={14} />}
                          aria-label={`Manage ${item.title}`}
                          disabled={actions.disabled}
                          onClick={(event) => actions.manage(item, event)}
                        >
                          <span className="finding-list-action-label">
                            Manage
                          </span>
                        </Button>
                      </ControlTooltip>
                    </div>
                  </li>
                );
              })}
            </ul>
          </details>
        );
      })}
    </div>
  );
}
