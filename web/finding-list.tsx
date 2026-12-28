import type { MouseEvent, ReactNode } from "react";
import { Button } from "./arc/button.tsx";
import { Menu } from "./arc/menu.tsx";
import {
  CHECKING_FIX,
  FindingStateMark,
  InboxFindingStateMark,
  inboxStateTone,
} from "./finding-state-mark.tsx";
import { CheckIcon, EditIcon, MoreIcon, UserPlusIcon } from "./icons.tsx";
import { ControlTooltip } from "./ui.tsx";
import { SeverityMark } from "./severity-mark.tsx";
import { findingHref } from "./finding-address.ts";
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

/** Where a finding is: the page's path, or its site when it is the front page. */
export function findingArea(surface: string) {
  try {
    const url = new URL(surface);
    return url.pathname === "/" ? url.host : url.pathname;
  } catch {
    return failureSurface(surface).label;
  }
}

/** The workflow state a row shows, with a fix that is being checked as its own. */
export const findingState = (
  item: FindingQueueItem,
  workflow: FindingQueue["workflow"],
) =>
  checkingFix(item)
    ? CHECKING_FIX
    : workflow.find((state) => state.key === (item.queueState || "triage"));

type RowEvent = { currentTarget: HTMLElement };

export function FindingList({
  items,
  workflow,
  selected,
  open,
  unreadMarks = true,
  inboxPresentation = false,
  match,
  selection,
  actions,
  onOpen,
  onSelect,
}: {
  items: FindingQueueItem[];
  workflow: FindingQueue["workflow"];
  /** The row the keyboard is on, or the one just returned from. */
  selected?: string;
  /** The finding on screen beside the list. */
  open?: string;
  /** Off for people whose role cannot save what they have read. */
  unreadMarks?: boolean;
  /** The approved inbox list presentation does not affect Search. */
  inboxPresentation?: boolean;
  /** Search highlights the visible text and quotes matches elsewhere. */
  match?: {
    mark: (text: string) => ReactNode;
    detail: (item: FindingQueueItem, area: string) => ReactNode;
  };
  /** While findings are being picked: the row's checkbox. */
  selection?: (item: FindingQueueItem) => ReactNode;
  onOpen?: (
    item: FindingQueueItem,
    event: MouseEvent<HTMLAnchorElement>,
  ) => void;
  onSelect?: (item: FindingQueueItem) => void;
  /** Absent when the person's role cannot change findings. */
  actions?: {
    assign: (item: FindingQueueItem, event: RowEvent) => void;
    manage: (item: FindingQueueItem, event: RowEvent) => void;
    // Present only where the reader can start fix checks.
    markFixed?: (item: FindingQueueItem) => void;
    disabled: boolean;
  };
}) {
  return (
    <ul
      className="finding-list"
      data-inbox-presentation={inboxPresentation || undefined}
      data-selecting={!!selection || undefined}
    >
      {items.map((item) => {
        const state = findingState(item, workflow);
        const area = isFindingSnoozed(item)
          ? `Until ${date(item.snoozedUntil!)}`
          : findingArea(item.surface);
        const closed = !!state && state.category !== "open";
        const unread = unreadMarks && !item.readAt;
        return (
          <li
            key={item.id}
            className="finding-list-row"
            data-finding-id={item.id}
            data-read={!unread}
            data-closed={closed || undefined}
            data-unread={unread || undefined}
            data-selected={(open ?? selected) === item.id || undefined}
            // The whole row opens the finding, through its own link.
            onClick={(event) => {
              if (
                !(event.target as Element).closest(
                  "a, button, input, label, [role=checkbox], [role=menu], [data-finding-status]",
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
                      metaKey: event.metaKey,
                      ctrlKey: event.ctrlKey,
                    }),
                  );
            }}
          >
            {/* The dot keeps its column when it is gone, so reading a finding
                never moves its title. */}
            <span className="finding-list-dot">
              {unread ? (
                <span
                  id={`unread-${item.id}`}
                  className="unread-dot"
                  role="img"
                  aria-label="Unread"
                />
              ) : null}
            </span>
            <span className="finding-list-title">
              <a
                data-search-row={match ? true : undefined}
                title={item.title}
                href={findingHref(item.id)}
                aria-current={open === item.id || undefined}
                aria-describedby={unread ? `unread-${item.id}` : undefined}
                onFocus={() => onSelect?.(item)}
                onClick={onOpen ? (event) => onOpen(item, event) : undefined}
              >
                {match ? match.mark(item.title) : item.title}
                {match?.detail(item, area)}
              </a>
            </span>
            <span className="finding-list-state">
              {selection?.(item) ??
                (inboxPresentation ? (
                  <ControlTooltip label={state?.name ?? "Unknown state"} portal>
                    <span
                      className="finding-workflow-mark"
                      role="img"
                      aria-label={state?.name ?? "Unknown state"}
                      tabIndex={0}
                      data-finding-status
                      data-tone={inboxStateTone(state)}
                    >
                      <InboxFindingStateMark state={state} />
                      <span
                        className="finding-workflow-touch-label"
                        aria-hidden="true"
                      >
                        {state?.name ?? "Unknown state"}
                      </span>
                    </span>
                  </ControlTooltip>
                ) : (
                  <span role="img" aria-label={state?.name} title={state?.name}>
                    <FindingStateMark state={state} workflow={workflow} />
                  </span>
                ))}
            </span>
            <span className="finding-list-facts">
              <SeverityMark level={item.severity} grid={inboxPresentation} />
              <span className="finding-list-area" title={item.surface}>
                {match ? match.mark(area) : area}
              </span>
            </span>
            <time
              className="finding-list-age"
              dateTime={item.createdAt}
              title={date(item.createdAt)}
            >
              {findingAge(item.createdAt)}
            </time>
            {actions && !selection ? (
              <Menu>
                <ControlTooltip
                  label="Finding actions"
                  portal
                  placement="below"
                >
                  <Menu.Trigger
                    render={
                      <Button
                        variant="ghost"
                        shape="square"
                        className="finding-list-more"
                        aria-label={`Actions for ${item.title}`}
                        disabled={actions.disabled}
                        icon={<MoreIcon />}
                      />
                    }
                  />
                </ControlTooltip>
                <RowMenu item={item} closed={closed} actions={actions} />
              </Menu>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function RowMenu({
  item,
  closed,
  actions,
}: {
  item: FindingQueueItem;
  closed: boolean;
  actions: NonNullable<Parameters<typeof FindingList>[0]["actions"]>;
}) {
  // A dialog opened from here gives the focus back to the row's own button.
  const from = (): RowEvent => ({
    currentTarget: document.querySelector<HTMLElement>(
      `[data-finding-id="${CSS.escape(item.id)}"] .finding-list-more`,
    )!,
  });
  return (
    <Menu.Content align="end">
      {actions.markFixed &&
      !closed &&
      !checkingFix(item) &&
      !item.duplicateOf &&
      !item.pullRequest &&
      ["confirmed", "suspected"].includes(item.status) ? (
        <Menu.Item
          icon={<CheckIcon />}
          onClick={() => actions.markFixed!(item)}
        >
          Mark fixed
        </Menu.Item>
      ) : null}
      <Menu.Item
        icon={<UserPlusIcon />}
        onClick={() => actions.assign(item, from())}
      >
        Assign…
      </Menu.Item>
      <Menu.Item
        icon={<EditIcon />}
        onClick={() => actions.manage(item, from())}
      >
        Manage…
      </Menu.Item>
    </Menu.Content>
  );
}
