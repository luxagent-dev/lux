import { HugeiconsIcon } from "@hugeicons/react";
import ArrowDown02Icon from "@hugeicons/core-free-icons/ArrowDown02Icon";
import ArrowRight01Icon from "@hugeicons/core-free-icons/ArrowRight01Icon";
import ArrowUpRight01Icon from "@hugeicons/core-free-icons/ArrowUpRight01Icon";
import Cancel01Icon from "@hugeicons/core-free-icons/Cancel01Icon";
import ComputerTerminal01Icon from "@hugeicons/core-free-icons/ComputerTerminal01Icon";
import FlashIcon from "@hugeicons/core-free-icons/FlashIcon";
import LaptopIcon from "@hugeicons/core-free-icons/LaptopIcon";
import Radar01Icon from "@hugeicons/core-free-icons/Radar01Icon";
import Search01Icon from "@hugeicons/core-free-icons/Search01Icon";
import SquareLock02Icon from "@hugeicons/core-free-icons/SquareLock02Icon";
import SmartPhone01Icon from "@hugeicons/core-free-icons/SmartPhone01Icon";
import ApiIcon from "@hugeicons/core-free-icons/ApiIcon";
import Cursor01Icon from "@hugeicons/core-free-icons/Cursor01Icon";
import RulerIcon from "@hugeicons/core-free-icons/RulerIcon";
import CreditCardIcon from "@hugeicons/core-free-icons/CreditCardIcon";
import PauseIcon from "@hugeicons/core-free-icons/PauseIcon";
import PlayIcon from "@hugeicons/core-free-icons/PlayIcon";
import ShoppingCart01Icon from "@hugeicons/core-free-icons/ShoppingCart01Icon";
import Tick02Icon from "@hugeicons/core-free-icons/Tick02Icon";
import InboxIcon from "@hugeicons/core-free-icons/InboxIcon";
import GitPullRequestIcon from "@hugeicons/core-free-icons/GitPullRequestIcon";
import Clock01Icon from "@hugeicons/core-free-icons/Clock01Icon";
import Folder01Icon from "@hugeicons/core-free-icons/Folder01Icon";
import PencilEdit02Icon from "@hugeicons/core-free-icons/PencilEdit02Icon";
import ArrowLeft01Icon from "@hugeicons/core-free-icons/ArrowLeft01Icon";
import ArrowDown01Icon from "@hugeicons/core-free-icons/ArrowDown01Icon";
import GitMergeIcon from "@hugeicons/core-free-icons/GitMergeIcon";
import GitPullRequestClosedIcon from "@hugeicons/core-free-icons/GitPullRequestClosedIcon";
import GitPullRequestDraftIcon from "@hugeicons/core-free-icons/GitPullRequestDraftIcon";
import RepeatIcon from "@hugeicons/core-free-icons/RepeatIcon";
import Calendar03Icon from "@hugeicons/core-free-icons/Calendar03Icon";
import FlowIcon from "@hugeicons/core-free-icons/FlowIcon";
import Settings01Icon from "@hugeicons/core-free-icons/Settings01Icon";
import WebhookIcon from "@hugeicons/core-free-icons/WebhookIcon";
import MoreHorizontalIcon from "@hugeicons/core-free-icons/MoreHorizontalIcon";
import FilterHorizontalIcon from "@hugeicons/core-free-icons/FilterHorizontalIcon";
import Bug01Icon from "@hugeicons/core-free-icons/Bug01Icon";
import Layout01Icon from "@hugeicons/core-free-icons/Layout01Icon";
import ConfusedIcon from "@hugeicons/core-free-icons/ConfusedIcon";
import InformationCircleIcon from "@hugeicons/core-free-icons/InformationCircleIcon";
import ViewIcon from "@hugeicons/core-free-icons/ViewIcon";
import ViewOffSlashIcon from "@hugeicons/core-free-icons/ViewOffSlashIcon";
import Alert02Icon from "@hugeicons/core-free-icons/Alert02Icon";
import LayoutGridIcon from "@hugeicons/core-free-icons/LayoutGridIcon";
import Key01Icon from "@hugeicons/core-free-icons/Key01Icon";
import SecurityCheckIcon from "@hugeicons/core-free-icons/SecurityCheckIcon";
import Plug01Icon from "@hugeicons/core-free-icons/Plug01Icon";
import Copy01Icon from "@hugeicons/core-free-icons/Copy01Icon";
import PlusSignIcon from "@hugeicons/core-free-icons/PlusSignIcon";
import MinusSignIcon from "@hugeicons/core-free-icons/MinusSignIcon";
import Link01Icon from "@hugeicons/core-free-icons/Link01Icon";
import Wrench01Icon from "@hugeicons/core-free-icons/Wrench01Icon";
import UserIcon from "@hugeicons/core-free-icons/UserIcon";

const ICONS = {
  down: ArrowDown02Icon,
  chevron: ArrowRight01Icon,
  out: ArrowUpRight01Icon,
  close: Cancel01Icon,
  phone: SmartPhone01Icon,
  click: Cursor01Icon,
  request: ApiIcon,
  ruler: RulerIcon,
  card: CreditCardIcon,
  pause: PauseIcon,
  play: PlayIcon,
  cart: ShoppingCart01Icon,
  terminal: ComputerTerminal01Icon,
  bolt: FlashIcon,
  laptop: LaptopIcon,
  radar: Radar01Icon,
  search: Search01Icon,
  lock: SquareLock02Icon,
  check: Tick02Icon,
  user: UserIcon,
  key: Key01Icon,
  shield: SecurityCheckIcon,
  plug: Plug01Icon,
  copy: Copy01Icon,
  add: PlusSignIcon,
  bug: Bug01Icon,
  minus: MinusSignIcon,
  ui: Layout01Icon,
  ux: ConfusedIcon,
  alert: Alert02Icon,
  info: InformationCircleIcon,
  show: ViewIcon,
  hide: ViewOffSlashIcon,
  all: LayoutGridIcon,
  filter: FilterHorizontalIcon,
  more: MoreHorizontalIcon,
  flow: FlowIcon,
  settings: Settings01Icon,
  webhook: WebhookIcon,
  merged: GitMergeIcon,
  closed: GitPullRequestClosedIcon,
  draft: GitPullRequestDraftIcon,
  recheck: RepeatIcon,
  scheduled: Calendar03Icon,
  inbox: InboxIcon,
  pull: GitPullRequestIcon,
  clock: Clock01Icon,
  folder: Folder01Icon,
  new: PencilEdit02Icon,
  back: ArrowLeft01Icon,
  open: ArrowDown01Icon,
  link: Link01Icon,
  wrench: Wrench01Icon,
};

export type IconName = keyof typeof ICONS;

/** Hugeicons, by the names used in the content files. Size it with a class. */
export function Icon({
  name,
  className,
  stroke = 1.5,
}: {
  name: IconName;
  className?: string;
  stroke?: number;
}) {
  return (
    <HugeiconsIcon
      icon={ICONS[name]}
      className={className}
      strokeWidth={stroke}
      aria-hidden="true"
    />
  );
}
