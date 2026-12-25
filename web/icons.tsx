import type { Icon, IconProps } from "@phosphor-icons/react";
import { BugIcon as Bug } from "@phosphor-icons/react/dist/csr/Bug";
import { HouseIcon as House } from "@phosphor-icons/react/dist/csr/House";
import { LightningIcon as Lightning } from "@phosphor-icons/react/dist/csr/Lightning";
import { MagnifyingGlassIcon as MagnifyingGlass } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { GearSixIcon as GearSix } from "@phosphor-icons/react/dist/csr/GearSix";
import { KeyIcon as Key } from "@phosphor-icons/react/dist/csr/Key";
import { ClockCounterClockwiseIcon as ClockCounterClockwise } from "@phosphor-icons/react/dist/csr/ClockCounterClockwise";
import { ShieldStarIcon as ShieldStar } from "@phosphor-icons/react/dist/csr/ShieldStar";
import { ShieldCheckIcon as ShieldCheck } from "@phosphor-icons/react/dist/csr/ShieldCheck";
import { CreditCardIcon as CreditCard } from "@phosphor-icons/react/dist/csr/CreditCard";
import { CopyIcon as Copy } from "@phosphor-icons/react/dist/csr/Copy";
import { GitPullRequestIcon as GitPullRequest } from "@phosphor-icons/react/dist/csr/GitPullRequest";
import { DownloadSimpleIcon as DownloadSimple } from "@phosphor-icons/react/dist/csr/DownloadSimple";
import { PlugsConnectedIcon as PlugsConnected } from "@phosphor-icons/react/dist/csr/PlugsConnected";
import { PlayCircleIcon as PlayCircle } from "@phosphor-icons/react/dist/csr/PlayCircle";
import { PauseCircleIcon as PauseCircle } from "@phosphor-icons/react/dist/csr/PauseCircle";
import { LinkIcon as Link } from "@phosphor-icons/react/dist/csr/Link";
import { LinkBreakIcon as LinkBreak } from "@phosphor-icons/react/dist/csr/LinkBreak";
import { ArrowsInIcon as ArrowsIn } from "@phosphor-icons/react/dist/csr/ArrowsIn";
import { ArrowsOutIcon as ArrowsOut } from "@phosphor-icons/react/dist/csr/ArrowsOut";
import { ArrowsLeftRightIcon as ArrowsLeftRight } from "@phosphor-icons/react/dist/csr/ArrowsLeftRight";
import { SelectionAllIcon as SelectionAll } from "@phosphor-icons/react/dist/csr/SelectionAll";
import { CrosshairIcon as Crosshair } from "@phosphor-icons/react/dist/csr/Crosshair";
import { CaretLeftIcon as CaretLeft } from "@phosphor-icons/react/dist/csr/CaretLeft";
import { CaretRightIcon as CaretRight } from "@phosphor-icons/react/dist/csr/CaretRight";
import { CaretDownIcon as CaretDown } from "@phosphor-icons/react/dist/csr/CaretDown";
import { CaretUpDownIcon as CaretUpDown } from "@phosphor-icons/react/dist/csr/CaretUpDown";
import { BellIcon as Bell } from "@phosphor-icons/react/dist/csr/Bell";
import { CheckIcon as Check } from "@phosphor-icons/react/dist/csr/Check";
import { PlusIcon as Plus } from "@phosphor-icons/react/dist/csr/Plus";
import { MinusIcon as Minus } from "@phosphor-icons/react/dist/csr/Minus";
import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import { TrashIcon as Trash } from "@phosphor-icons/react/dist/csr/Trash";
import { PencilSimpleIcon as PencilSimple } from "@phosphor-icons/react/dist/csr/PencilSimple";
import { InfoIcon as Info } from "@phosphor-icons/react/dist/csr/Info";
import { FunnelSimpleIcon as FunnelSimple } from "@phosphor-icons/react/dist/csr/FunnelSimple";
import { ArrowClockwiseIcon as ArrowClockwise } from "@phosphor-icons/react/dist/csr/ArrowClockwise";
import { SortDescendingIcon as SortDescending } from "@phosphor-icons/react/dist/csr/SortDescending";
import { ListIcon as List } from "@phosphor-icons/react/dist/csr/List";
import { DotsThreeVerticalIcon as DotsThreeVertical } from "@phosphor-icons/react/dist/csr/DotsThreeVertical";
import { ArrowUpIcon as ArrowUp } from "@phosphor-icons/react/dist/csr/ArrowUp";
import { ArrowDownIcon as ArrowDown } from "@phosphor-icons/react/dist/csr/ArrowDown";
import { ArchiveIcon as Archive } from "@phosphor-icons/react/dist/csr/Archive";
import { ArrowCounterClockwiseIcon as ArrowCounterClockwise } from "@phosphor-icons/react/dist/csr/ArrowCounterClockwise";
import { ArrowSquareOutIcon as ArrowSquareOut } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { VideoCameraIcon as VideoCamera } from "@phosphor-icons/react/dist/csr/VideoCamera";
import { HandPalmIcon as HandPalm } from "@phosphor-icons/react/dist/csr/HandPalm";
import { GitPullRequestClosedIcon } from "@primer/octicons-react/GitPullRequestClosedIcon";

import { BrowserIcon as Browser } from "@phosphor-icons/react/dist/csr/Browser";
import { FolderIcon as Folder } from "@phosphor-icons/react/dist/csr/Folder";
import { LockSimpleIcon as LockSimple } from "@phosphor-icons/react/dist/csr/LockSimple";
import { CheckSquareIcon as CheckSquare } from "@phosphor-icons/react/dist/csr/CheckSquare";
import { BookmarkSimpleIcon as BookmarkSimple } from "@phosphor-icons/react/dist/csr/BookmarkSimple";
import { FloppyDiskIcon as FloppyDisk } from "@phosphor-icons/react/dist/csr/FloppyDisk";
import { WarningCircleIcon as WarningCircle } from "@phosphor-icons/react/dist/csr/WarningCircle";
import { FilesIcon as Files } from "@phosphor-icons/react/dist/csr/Files";
import { SparkleIcon as Sparkle } from "@phosphor-icons/react/dist/csr/Sparkle";
import { CursorIcon as Cursor } from "@phosphor-icons/react/dist/csr/Cursor";
import { CircleNotchIcon as CircleNotch } from "@phosphor-icons/react/dist/csr/CircleNotch";
import { GlobeIcon as Globe } from "@phosphor-icons/react/dist/csr/Globe";
import { ArrowRightIcon as ArrowRight } from "@phosphor-icons/react/dist/csr/ArrowRight";
import { ArrowLeftIcon as ArrowLeft } from "@phosphor-icons/react/dist/csr/ArrowLeft";
import { UserPlusIcon as UserPlus } from "@phosphor-icons/react/dist/csr/UserPlus";
import { EnvelopeSimpleIcon as EnvelopeSimple } from "@phosphor-icons/react/dist/csr/EnvelopeSimple";

type LuxIconProps = Omit<IconProps, "weight" | "size"> & { size?: number };

function icon(Component: Icon) {
  return function LuxIcon({ size = 16, className, ...props }: LuxIconProps) {
    return (
      <Component
        aria-hidden="true"
        {...props}
        size={size}
        weight="regular"
        className={className ? `lux-icon ${className}` : "lux-icon"}
      />
    );
  };
}

export const HomeIcon = icon(House);
export const BugIcon = icon(Bug);
export const AgentIcon = icon(Lightning);
export const SearchIcon = icon(MagnifyingGlass);
export const SettingsIcon = icon(GearSix);
export const KeyIcon = icon(Key);
export const HistoryIcon = icon(ClockCounterClockwise);
export const AdminIcon = icon(ShieldStar);
export const TokenIcon = icon(ShieldCheck);
export const BillingIcon = icon(CreditCard);
export const CopyIcon = icon(Copy);
export const PullRequestIcon = icon(GitPullRequest);
export const GlobeIcon = icon(Globe);
export const ArrowRightIcon = icon(ArrowRight);
export const ArrowLeftIcon = icon(ArrowLeft);
export const UserPlusIcon = icon(UserPlus);
export const MailIcon = icon(EnvelopeSimple);
export const DownloadIcon = icon(DownloadSimple);
export const ConnectionIcon = icon(PlugsConnected);
export const VerifyFixIcon = icon(ShieldCheck);
export const CursorIcon = icon(Cursor);
export const PlayIcon = icon(PlayCircle);
export const PauseIcon = icon(PauseCircle);
export const LinkIcon = icon(Link);
export const UnlinkIcon = icon(LinkBreak);
export const ResetViewIcon = icon(ArrowsIn);
export const ExitFullscreenIcon = icon(ArrowsIn);
export const FullscreenIcon = icon(ArrowsOut);
export const WipeIcon = icon(ArrowsLeftRight);
export const ChangeOutlinesIcon = icon(SelectionAll);
export const FocusChangeIcon = icon(Crosshair);
export const PreviousIcon = icon(CaretLeft);
export const NextIcon = icon(CaretRight);
export const DownIcon = icon(CaretDown);
export const UpDownIcon = icon(CaretUpDown);
export const NotificationsIcon = icon(Bell);
export const CheckIcon = icon(Check);
export const PlusIcon = icon(Plus);
export const MinusIcon = icon(Minus);
export const CloseIcon = icon(X);
export const TrashIcon = icon(Trash);
export const EditIcon = icon(PencilSimple);
export const InfoIcon = icon(Info);
export const FilterIcon = icon(FunnelSimple);
export const RefreshIcon = icon(ArrowClockwise);
export const MoveBackIcon = icon(SortDescending);
export const SortIcon = icon(SortDescending);
export const ListIcon = icon(List);
export const MoreIcon = icon(DotsThreeVertical);
export const MoveUpIcon = icon(ArrowUp);
export const MoveDownIcon = icon(ArrowDown);
export const ArchiveIcon = icon(Archive);
export const RestoreIcon = icon(ArrowCounterClockwise);
export const OpenIcon = icon(ArrowSquareOut);
export const VideoIcon = icon(VideoCamera);
export const StopIcon = icon(HandPalm);

// GitHub's exact closed-PR symbol is the explicit exception to Phosphor.
export function ClosePullRequestIcon({
  size = 16,
  className,
  ...props
}: LuxIconProps) {
  return (
    <GitPullRequestClosedIcon
      aria-hidden="true"
      {...props}
      size={size}
      className={className ? `lux-icon ${className}` : "lux-icon"}
    />
  );
}

export const AppIcon = icon(Browser);
export const FilesIcon = icon(Files);
export const SparkleIcon = icon(Sparkle);
export const LoadingIcon = icon(CircleNotch);
export const FolderIcon = icon(Folder);
export const LockIcon = icon(LockSimple);
export const ViewsIcon = icon(BookmarkSimple);
export const SaveViewIcon = icon(FloppyDisk);
export const WarningIcon = icon(WarningCircle);
export const SelectIcon = icon(CheckSquare);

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
