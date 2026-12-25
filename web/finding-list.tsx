import type { MouseEvent, ReactNode } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { CHECKING_FIX, FindingStateMark } from "./finding-state-mark.tsx";
import { CheckIcon, DownIcon, UserPlusIcon, MoreIcon } from "./icons.tsx";
import { SeverityMark } from "./severity-mark.tsx";
import { ControlTooltip } from "./ui.tsx";
import { failureSurface } from "../src/finding-reading.ts";
import { isFindingSnoozed } from "../src/finding-snooze-status.ts";
import { date, type FindingQueue, type FindingQueueItem } from "./model.ts";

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

// Workflow order, with findings under a fix check between open and closed.
function groupFindings(
  items: FindingQueueItem[],
  workflow: FindingQueue["workflow"],
) {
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
  return { ordered, groups };
}

/** The findings in the order the list shows them. */
export function orderedFindings(
  items: FindingQueueItem[],
  workflow: FindingQueue["workflow"],
) {
  const { ordered, groups } = groupFindings(items, workflow);
  return ordered.flatMap((state) => groups.get(state.key) || []);
}

export function FindingList({
  items,
  workflow,
  assignees,
  expanded,
  selection,
  actions,
  openId,
  seen,
  onOpen,
}: {
  items: FindingQueueItem[];
  workflow: FindingQueue["workflow"];
  assignees: Record<string, string>;
  expanded: boolean;
  /** The finding shown beside the list. */
  openId?: string;
  /** Findings opened since the list was loaded. */
  seen?: Set<string>;
  onOpen?: (
    item: FindingQueueItem,
    event: MouseEvent<HTMLAnchorElement>,
  ) => void;
  selection?: (item: FindingQueueItem) => ReactNode;
  /** Absent when the person's role cannot change findings. */
  actions?: {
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
  const { ordered, groups } = groupFindings(items, workflow);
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
                const read = !!item.readAt || !!seen?.has(item.id);
                return (
                  <li
                    key={item.id}
                    className="finding-list-row"
                    data-finding-id={item.id}
                    data-read={read}
                    data-closed={state.category !== "open" || undefined}
                    // The whole row opens the finding, through its own link.
                    onClick={(event) => {
                      if (
                        !(event.target as Element).closest(
                          "a, button, input, label, [role=checkbox]",
                        ) &&
                        event.currentTarget.contains(event.target as Element)
                      )
                        event.currentTarget
                          .querySelector<HTMLElement>(".finding-list-title a")
                          ?.dispatchEvent(
                            new window.MouseEvent("click", {
                              bubbles: true,
                              cancelable: true,
                              detail: 1,
                            }),
                          );
                    }}
                  >
                    {selection ? (
                      <span className="finding-list-select">
                        {selection(item)}
                      </span>
                    ) : (
                      <FindingStateMark state={state} workflow={workflow} />
                    )}
                    <div className="finding-list-title">
                      {!read ? (
                        <span
                          className="unread-dot"
                          role="img"
                          aria-label="Unread"
                        />
                      ) : null}
                      <a
                        href={`#finding/${item.id}`}
                        aria-current={openId === item.id ? "true" : undefined}
                        onClick={
                          onOpen ? (event) => onOpen(item, event) : undefined
                        }
                      >
                        {item.title}
                      </a>
                    </div>
                    <time
                      className="finding-list-age"
                      dateTime={item.createdAt}
                      title={date(item.createdAt)}
                    >
                      {findingAge(item.createdAt)}
                    </time>
                    <div className="finding-list-meta">
                      <SeverityMark level={item.severity} />
                      <span className="finding-list-path">{path}</span>
                      {isFindingSnoozed(item) ? (
                        <span className="finding-list-path">
                          Snoozed until {date(item.snoozedUntil!)}
                        </span>
                      ) : null}
                      {priority === "urgent" || priority === "high" ? (
                        <span
                          className="finding-list-priority"
                          data-priority={priority}
                        >
                          {priority === "urgent" ? "Urgent" : "High priority"}
                        </span>
                      ) : null}
                      {tags.length ? (
                        <span className="finding-list-tags">
                          <span className="finding-tag">{tags[0]}</span>
                          {tags.length > 1 ? (
                            <span
                              className="finding-list-more"
                              title={tags.slice(1).join(", ")}
                            >
                              +{tags.length - 1}
                            </span>
                          ) : null}
                        </span>
                      ) : null}
                      {assignee ? <Initial name={assignee} /> : null}
                    </div>
                    {actions ? (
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
                    ) : null}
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
