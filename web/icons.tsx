import type { ComponentProps } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import AlertCircle from "@hugeicons/core-free-icons/AlertCircleIcon";
import MinusSignCircle from "@hugeicons/core-free-icons/MinusSignCircleIcon";
import Alert02 from "@hugeicons/core-free-icons/Alert02Icon";
import Archive02 from "@hugeicons/core-free-icons/Archive02Icon";
import Analytics01 from "@hugeicons/core-free-icons/Analytics01Icon";
import CommandLine from "@hugeicons/core-free-icons/CommandLineIcon";
import SidebarLeft01 from "@hugeicons/core-free-icons/SidebarLeft01Icon";
import ArrowDown01 from "@hugeicons/core-free-icons/ArrowDown01Icon";
import ArrowDown02 from "@hugeicons/core-free-icons/ArrowDown02Icon";
import ArrowLeft01 from "@hugeicons/core-free-icons/ArrowLeft01Icon";
import ArrowLeft02 from "@hugeicons/core-free-icons/ArrowLeft02Icon";
import ArrowLeftRight from "@hugeicons/core-free-icons/ArrowLeftRightIcon";
import ArrowRight01 from "@hugeicons/core-free-icons/ArrowRight01Icon";
import ArrowRight02 from "@hugeicons/core-free-icons/ArrowRight02Icon";
import ArrowShrink02 from "@hugeicons/core-free-icons/ArrowShrink02Icon";
import ArrowUp01 from "@hugeicons/core-free-icons/ArrowUp01Icon";
import ArrowUp02 from "@hugeicons/core-free-icons/ArrowUp02Icon";
import Bookmark02 from "@hugeicons/core-free-icons/Bookmark02Icon";
import Browser from "@hugeicons/core-free-icons/BrowserIcon";
import Bug01 from "@hugeicons/core-free-icons/Bug01Icon";
import Calendar03 from "@hugeicons/core-free-icons/Calendar03Icon";
import Cancel01 from "@hugeicons/core-free-icons/Cancel01Icon";
import CheckmarkSquare02 from "@hugeicons/core-free-icons/CheckmarkSquare02Icon";
import Clock01 from "@hugeicons/core-free-icons/Clock01Icon";
import CloudUpload from "@hugeicons/core-free-icons/CloudUploadIcon";
import Copy01 from "@hugeicons/core-free-icons/Copy01Icon";
import CreditCard from "@hugeicons/core-free-icons/CreditCardIcon";
import Cursor01 from "@hugeicons/core-free-icons/Cursor01Icon";
import Delete02 from "@hugeicons/core-free-icons/Delete02Icon";
import Download04 from "@hugeicons/core-free-icons/Download04Icon";
import Files01 from "@hugeicons/core-free-icons/Files01Icon";
import FilterHorizontal from "@hugeicons/core-free-icons/FilterHorizontalIcon";
import Flash from "@hugeicons/core-free-icons/FlashIcon";
import FloppyDisk from "@hugeicons/core-free-icons/FloppyDiskIcon";
import Folder01 from "@hugeicons/core-free-icons/Folder01Icon";
import GitCommitHorizontal from "@hugeicons/core-free-icons/GitCommitHorizontalIcon";
import Comment01 from "@hugeicons/core-free-icons/Comment01Icon";
import CheckmarkCircle02 from "@hugeicons/core-free-icons/CheckmarkCircle02Icon";
import GitPullRequest from "@hugeicons/core-free-icons/GitPullRequestIcon";
import GitPullRequestClosed from "@hugeicons/core-free-icons/GitPullRequestClosedIcon";
import Globe02 from "@hugeicons/core-free-icons/Globe02Icon";
import Inbox from "@hugeicons/core-free-icons/InboxIcon";
import Wrench01 from "@hugeicons/core-free-icons/Wrench01Icon";
import InformationCircle from "@hugeicons/core-free-icons/InformationCircleIcon";
import Key01 from "@hugeicons/core-free-icons/Key01Icon";
import Link01 from "@hugeicons/core-free-icons/Link01Icon";
import LinkSquare02 from "@hugeicons/core-free-icons/LinkSquare02Icon";
import Loading03 from "@hugeicons/core-free-icons/Loading03Icon";
import Mail01 from "@hugeicons/core-free-icons/Mail01Icon";
import Menu01 from "@hugeicons/core-free-icons/Menu01Icon";
import MinusSign from "@hugeicons/core-free-icons/MinusSignIcon";
import MoreHorizontal from "@hugeicons/core-free-icons/MoreHorizontalIcon";
import Notification03 from "@hugeicons/core-free-icons/Notification03Icon";
import PauseCircle from "@hugeicons/core-free-icons/PauseCircleIcon";
import PencilEdit01 from "@hugeicons/core-free-icons/PencilEdit01Icon";
import PencilEdit02 from "@hugeicons/core-free-icons/PencilEdit02Icon";
import PlayCircle from "@hugeicons/core-free-icons/PlayCircleIcon";
import Plug01 from "@hugeicons/core-free-icons/Plug01Icon";
import PlusSign from "@hugeicons/core-free-icons/PlusSignIcon";
import Refresh from "@hugeicons/core-free-icons/RefreshIcon";
import Repeat from "@hugeicons/core-free-icons/RepeatIcon";
import Search01 from "@hugeicons/core-free-icons/Search01Icon";
import SecurityCheck from "@hugeicons/core-free-icons/SecurityCheckIcon";
import Settings01 from "@hugeicons/core-free-icons/Settings01Icon";
import Sorting05 from "@hugeicons/core-free-icons/Sorting05Icon";
import Sparkles from "@hugeicons/core-free-icons/SparklesIcon";
import StopCircle from "@hugeicons/core-free-icons/StopCircleIcon";
import Target02 from "@hugeicons/core-free-icons/Target02Icon";
import Tick02 from "@hugeicons/core-free-icons/Tick02Icon";
import Undo02 from "@hugeicons/core-free-icons/Undo02Icon";
import UnfoldMore from "@hugeicons/core-free-icons/UnfoldMoreIcon";
import Unlink01 from "@hugeicons/core-free-icons/Unlink01Icon";
import UserAdd01 from "@hugeicons/core-free-icons/UserAdd01Icon";
import UserShield01 from "@hugeicons/core-free-icons/UserShield01Icon";
import Video01 from "@hugeicons/core-free-icons/Video01Icon";

// Hugeicons at one stroke, the set the console on the homepage uses.
type LuxIconProps = Omit<
  ComponentProps<typeof HugeiconsIcon>,
  "icon" | "altIcon" | "size" | "ref"
> & { size?: number };

function icon(glyph: ComponentProps<typeof HugeiconsIcon>["icon"]) {
  return function LuxIcon({ size = 16, className, ...props }: LuxIconProps) {
    return (
      <HugeiconsIcon
        aria-hidden="true"
        strokeWidth={1.5}
        {...props}
        icon={glyph}
        size={size}
        className={className ? `lux-icon ${className}` : "lux-icon"}
      />
    );
  };
}

export const BugIcon = icon(Bug01);
export const AgentIcon = icon(Flash);
export const SearchIcon = icon(Search01);
export const SettingsIcon = icon(Settings01);
export const KeyIcon = icon(Key01);
export const HistoryIcon = icon(Clock01);
export const AdminIcon = icon(UserShield01);
export const TokenIcon = icon(SecurityCheck);
export const BillingIcon = icon(CreditCard);
export const CopyIcon = icon(Copy01);
export const CommitIcon = icon(GitCommitHorizontal);
export const CommentIcon = icon(Comment01);
export const ChecksIcon = icon(CheckmarkCircle02);
export const PullRequestIcon = icon(GitPullRequest);
export const GlobeIcon = icon(Globe02);
export const ArrowRightIcon = icon(ArrowRight02);
export const ArrowLeftIcon = icon(ArrowLeft02);
export const UserPlusIcon = icon(UserAdd01);
export const MailIcon = icon(Mail01);
export const DownloadIcon = icon(Download04);
export const UploadIcon = icon(CloudUpload);
export const ConnectionIcon = icon(Plug01);
export const VerifyFixIcon = icon(SecurityCheck);
export const CursorIcon = icon(Cursor01);
export const PlayIcon = icon(PlayCircle);
export const PauseIcon = icon(PauseCircle);
export const LinkIcon = icon(Link01);
export const UnlinkIcon = icon(Unlink01);
export const ResetViewIcon = icon(ArrowShrink02);
export const WipeIcon = icon(ArrowLeftRight);
export const FocusChangeIcon = icon(Target02);
export const PreviousIcon = icon(ArrowLeft01);
export const NextIcon = icon(ArrowRight01);
export const DownIcon = icon(ArrowDown01);
export const UpDownIcon = icon(UnfoldMore);
export const NotificationsIcon = icon(Notification03);
export const CheckIcon = icon(Tick02);
export const PlusIcon = icon(PlusSign);
export const MinusIcon = icon(MinusSign);
export const CloseIcon = icon(Cancel01);
export const TrashIcon = icon(Delete02);
export const EditIcon = icon(PencilEdit01);
export const InfoIcon = icon(InformationCircle);
export const FilterIcon = icon(FilterHorizontal);
export const RefreshIcon = icon(Refresh);
export const MoveBackIcon = icon(Sorting05);
export const SortIcon = icon(Sorting05);
export const ListIcon = icon(Menu01);
export const MoreIcon = icon(MoreHorizontal);
export const MoveUpIcon = icon(ArrowUp02);
export const MoveDownIcon = icon(ArrowDown02);
export const ArchiveIcon = icon(Archive02);
export const RestoreIcon = icon(Undo02);
export const OpenIcon = icon(LinkSquare02);
export const VideoIcon = icon(Video01);
export const StopIcon = icon(StopCircle);

export const ClosePullRequestIcon = icon(GitPullRequestClosed);
/** Start something new: the console's pencil. */
export const NewIcon = icon(PencilEdit02);
export const ActivityIcon = icon(Analytics01);
export const CommandIcon = icon(CommandLine);
export const SidebarIcon = icon(SidebarLeft01);
export const UpIcon = icon(ArrowUp01);
export const RecheckIcon = icon(Repeat);
export const ScheduleIcon = icon(Calendar03);
export const AppIcon = icon(Browser);
export const FilesIcon = icon(Files01);
export const SparkleIcon = icon(Sparkles);
export const LoadingIcon = icon(Loading03);
export const InboxIcon = icon(Inbox);
export const WrenchIcon = icon(Wrench01);
export const FolderIcon = icon(Folder01);
export const ViewsIcon = icon(Bookmark02);
export const SaveViewIcon = icon(FloppyDisk);
export const AlertCircleIcon = icon(AlertCircle);
export const MinusCircleIcon = icon(MinusSignCircle);
export const WarningIcon = icon(Alert02);
export const SelectIcon = icon(CheckmarkSquare02);

/** The small filled triangle of a group that folds. */
export function FoldIcon() {
  return (
    <svg
      className="fold-icon"
      viewBox="0 0 8 8"
      width={8}
      height={8}
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M1.6 2.5h4.8L4 5.9Z"
        fill="currentColor"
        stroke="currentColor"
        strokeWidth="0.8"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Where a finding stands: a ring, half full once work has begun, a filled
    check when it is done, a crossed ring when it is closed another way. */
export function StateIcon({
  state,
}: {
  state: "open" | "started" | "checking" | "done" | "closed";
}) {
  return (
    <svg
      className="finding-state-mark"
      data-state={state}
      viewBox="0 0 14 14"
      width={15}
      height={15}
      fill="none"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
    >
      {state === "done" ? (
        <>
          <circle cx="7" cy="7" r="7" fill="currentColor" />
          <path
            className="finding-state-check"
            d="M4 7.2 6.2 9.3 10 5"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
        </>
      ) : (
        <>
          <circle
            cx="7"
            cy="7"
            r="6"
            stroke="currentColor"
            strokeDasharray={state === "checking" ? "1.8 2.9" : undefined}
          />
          {state === "started" ? (
            <path d="M7 3.5a3.5 3.5 0 0 1 0 7Z" fill="currentColor" />
          ) : state === "closed" ? (
            <path d="M4.5 7h5" stroke="currentColor" />
          ) : null}
        </>
      )}
    </svg>
  );
}

// Service marks from Simple Icons (CC0, https://simpleicons.org). Slack's single
// path is split into the four parts of its official colors. GitHub and Linear publish only
// black and white marks, so they follow the text color.
const SLACK: ["red" | "blue" | "green" | "yellow", string][] = [
  [
    "red",
    "M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52z",
  ],
  [
    "red",
    "M6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313z",
  ],
  [
    "blue",
    "M8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834z",
  ],
  [
    "blue",
    "M8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312z",
  ],
  [
    "green",
    "M18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834z",
  ],
  [
    "green",
    "M17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312z",
  ],
  [
    "yellow",
    "M15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52z",
  ],
  [
    "yellow",
    "M15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z",
  ],
];
const DISCORD =
  "M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z";
const JIRA =
  "M11.571 11.513H0a5.218 5.218 0 0 0 5.232 5.215h2.13v2.057A5.215 5.215 0 0 0 12.575 24V12.518a1.005 1.005 0 0 0-1.005-1.005zm5.723-5.756H5.736a5.215 5.215 0 0 0 5.215 5.214h2.129v2.058a5.218 5.218 0 0 0 5.215 5.214V6.758a1.001 1.001 0 0 0-1.001-1.001zM23.013 0H11.455a5.215 5.215 0 0 0 5.215 5.215h2.129v2.057A5.215 5.215 0 0 0 24 12.483V1.005A1.001 1.001 0 0 0 23.013 0Z";
const GITHUB =
  "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12";

export type Service = "slack" | "discord" | "jira" | "github" | "linear";

export function ServiceLogo({
  service,
  size = 16,
}: {
  service: Service;
  size?: 14 | 16 | 20;
}) {
  if (service === "linear")
    return (
      <span
        className="service-logo linear-mark"
        style={{ width: size, height: size, flexBasis: size }}
        aria-hidden="true"
      >
        <img
          className="linear-mark-on-light"
          src="/integrations/linear/logo-dark.svg"
          width={size}
          height={size}
          alt=""
        />
        <img
          className="linear-mark-on-dark"
          src="/integrations/linear/logo-light.svg"
          width={size}
          height={size}
          alt=""
        />
      </span>
    );
  return (
    <svg
      className={`service-logo service-logo-${service}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      {service === "slack" ? (
        SLACK.map(([part, d]) => (
          <path key={d} className={`service-logo-slack-${part}`} d={d} />
        ))
      ) : (
        <path
          d={
            service === "discord" ? DISCORD : service === "jira" ? JIRA : GITHUB
          }
        />
      )}
    </svg>
  );
}

// Motion glyphs adapted from the free Arc controls. See uiarc/LICENSE.
import { motion as iconMotion } from "motion/react";
import { motionTokensV2 as glyphMotion } from "./uiarc/motion-tokens";
export { HugeiconsIcon };
export type { IconSvgElement } from "@hugeicons/react";
export function ArcCopyGlyph({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="9" y="9" width="12" height="12" rx="2.5" />
      <path d="M5 15c-1.1 0-2-.9-2-2V5c0-1.1.9-2 2-2h8c1.1 0 2 .9 2 2" />
    </svg>
  );
}
export function ArcCopiedGlyph({
  size,
  reduced,
}: {
  size: number;
  reduced: boolean;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <iconMotion.path
        d="M5.5 12.5l4 4 9-9"
        initial={reduced ? false : { pathLength: 0 }}
        animate={{ pathLength: 1 }}
        transition={
          reduced
            ? { duration: 0 }
            : {
                duration: 0.15,
                ease: [...glyphMotion.ease.enter] as [
                  number,
                  number,
                  number,
                  number,
                ],
                delay: 0.03,
              }
        }
      />
    </svg>
  );
}
export function ArcCopyErrorGlyph({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.5v5" />
      <path d="M12 16.2h.01" />
    </svg>
  );
}
export function ArcCheckboxGlyph({
  className,
  mixed,
  on,
  reduced,
}: {
  className?: string;
  mixed: boolean;
  on: boolean;
  reduced: boolean;
}) {
  return (
    <svg
      className={className}
      viewBox="0 0 18 18"
      fill="none"
      focusable="false"
    >
      <iconMotion.path
        initial={false}
        animate={{
          d: mixed
            ? "M4.75 9 L9 9 L13.25 9"
            : "M4.25 9.25 L7.25 12.25 L13.75 5.75",
          pathLength: on ? 1 : 0,
          opacity: on ? 1 : 0,
        }}
        transition={
          reduced
            ? { duration: 0 }
            : {
                d: glyphMotion.spring.morph,
                pathLength: glyphMotion.spring.snappy,
                opacity: {
                  duration: on
                    ? glyphMotion.duration.instant
                    : glyphMotion.duration.fast,
                  ease: [...glyphMotion.ease.standard],
                },
              }
        }
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
export function ArcHoldGlyph({ reduced }: { reduced: boolean }) {
  return (
    <svg
      width={18}
      height={18}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <iconMotion.path
        d="M4 12.5l5 5L20 6.5"
        initial={reduced ? false : { pathLength: 0, opacity: 0 }}
        animate={{ pathLength: 1, opacity: 1 }}
        transition={{
          pathLength: {
            duration: glyphMotion.duration.considered,
            ease: [...glyphMotion.ease.enter],
          },
          opacity: { duration: glyphMotion.duration.instant / 2 },
        }}
      />
    </svg>
  );
}
export { default as ArcArrowDown01Icon } from "@hugeicons/core-free-icons/ArrowDown01Icon";
export { default as ArcCancel01Icon } from "@hugeicons/core-free-icons/Cancel01Icon";
export { default as ArcCommandIcon } from "@hugeicons/core-free-icons/CommandIcon";
export { default as ArcDelete02Icon } from "@hugeicons/core-free-icons/Delete02Icon";
export { default as ArcEraser01Icon } from "@hugeicons/core-free-icons/Eraser01Icon";
export { default as ArcSearch01Icon } from "@hugeicons/core-free-icons/Search01Icon";
export { default as ArcTick02Icon } from "@hugeicons/core-free-icons/Tick02Icon";

// GitHub Octicons v19.44.0. See octicons-LICENSE.
export function DraftPullIcon() {
  return (
    <svg
      aria-hidden="true"
      width="1.0625rem"
      height="1.0625rem"
      fill="currentColor"
      viewBox="0 0 16 16"
    >
      <path d="M3.25 1A2.25 2.25 0 0 1 4 5.372v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.251 2.251 0 0 1 3.25 1Zm9.5 14a2.25 2.25 0 1 1 0-4.5 2.25 2.25 0 0 1 0 4.5ZM2.5 3.25a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0ZM3.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm9.5 0a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM14 7.5a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0Zm0-4.25a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0Z" />
    </svg>
  );
}
export function OpenPullIcon() {
  return (
    <svg
      aria-hidden="true"
      width="1.0625rem"
      height="1.0625rem"
      fill="currentColor"
      viewBox="0 0 16 16"
    >
      <path d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z" />
    </svg>
  );
}
export function MergedPullIcon() {
  return (
    <svg
      aria-hidden="true"
      width="1.0625rem"
      height="1.0625rem"
      fill="currentColor"
      viewBox="0 0 16 16"
    >
      <path d="M5.45 5.154A4.25 4.25 0 0 0 9.25 7.5h1.378a2.251 2.251 0 1 1 0 1.5H9.25A5.734 5.734 0 0 1 5 7.123v3.505a2.25 2.25 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.95-.218ZM4.25 13.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm8.5-4.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM5 3.25a.75.75 0 1 0 0 .005V3.25Z" />
    </svg>
  );
}
