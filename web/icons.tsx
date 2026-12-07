import type { Icon, IconProps } from "@phosphor-icons/react";
import { BugIcon as Bug } from "@phosphor-icons/react/dist/csr/Bug";
import { TargetIcon as Target } from "@phosphor-icons/react/dist/csr/Target";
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
import { FilesIcon as Files } from "@phosphor-icons/react/dist/csr/Files";
import { SparkleIcon as Sparkle } from "@phosphor-icons/react/dist/csr/Sparkle";
import { CircleNotchIcon as CircleNotch } from "@phosphor-icons/react/dist/csr/CircleNotch";
import { TrayIcon as Tray } from "@phosphor-icons/react/dist/csr/Tray";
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

export const BugIcon = icon(Bug);
export const AgentIcon = icon(Target);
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
export const AllFindingsIcon = icon(Tray);
