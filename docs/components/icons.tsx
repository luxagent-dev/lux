import { HugeiconsIcon } from "@hugeicons/react";
import ArrowDown01Icon from "@hugeicons/core-free-icons/ArrowDown01Icon";
import ArrowLeft02Icon from "@hugeicons/core-free-icons/ArrowLeft02Icon";
import ArrowRight01Icon from "@hugeicons/core-free-icons/ArrowRight01Icon";
import ArrowRight02Icon from "@hugeicons/core-free-icons/ArrowRight02Icon";
import BookOpen01Icon from "@hugeicons/core-free-icons/BookOpen01Icon";
import BrowserIcon from "@hugeicons/core-free-icons/BrowserIcon";
import BubbleChatIcon from "@hugeicons/core-free-icons/BubbleChatIcon";
import Bug01Icon from "@hugeicons/core-free-icons/Bug01Icon";
import Cancel01Icon from "@hugeicons/core-free-icons/Cancel01Icon";
import CheckmarkCircle02Icon from "@hugeicons/core-free-icons/CheckmarkCircle02Icon";
import Clock01Icon from "@hugeicons/core-free-icons/Clock01Icon";
import ComputerIcon from "@hugeicons/core-free-icons/ComputerIcon";
import ComputerTerminal01Icon from "@hugeicons/core-free-icons/ComputerTerminal01Icon";
import Copy01Icon from "@hugeicons/core-free-icons/Copy01Icon";
import CreditCardIcon from "@hugeicons/core-free-icons/CreditCardIcon";
import DashboardSpeed02Icon from "@hugeicons/core-free-icons/DashboardSpeed02Icon";
import Database01Icon from "@hugeicons/core-free-icons/Database01Icon";
import File02Icon from "@hugeicons/core-free-icons/File02Icon";
import Folder01Icon from "@hugeicons/core-free-icons/Folder01Icon";
import GitBranchIcon from "@hugeicons/core-free-icons/GitBranchIcon";
import GitPullRequestIcon from "@hugeicons/core-free-icons/GitPullRequestIcon";
import HashtagIcon from "@hugeicons/core-free-icons/HashtagIcon";
import Home01Icon from "@hugeicons/core-free-icons/Home01Icon";
import InformationCircleIcon from "@hugeicons/core-free-icons/InformationCircleIcon";
import Key01Icon from "@hugeicons/core-free-icons/Key01Icon";
import LaptopIcon from "@hugeicons/core-free-icons/LaptopIcon";
import Mail01Icon from "@hugeicons/core-free-icons/Mail01Icon";
import Menu01Icon from "@hugeicons/core-free-icons/Menu01Icon";
import Moon02Icon from "@hugeicons/core-free-icons/Moon02Icon";
import PencilEdit02Icon from "@hugeicons/core-free-icons/PencilEdit02Icon";
import PlayCircleIcon from "@hugeicons/core-free-icons/PlayCircleIcon";
import Plug01Icon from "@hugeicons/core-free-icons/Plug01Icon";
import Rocket01Icon from "@hugeicons/core-free-icons/Rocket01Icon";
import Search01Icon from "@hugeicons/core-free-icons/Search01Icon";
import ServerStack01Icon from "@hugeicons/core-free-icons/ServerStack01Icon";
import SidebarLeftIcon from "@hugeicons/core-free-icons/SidebarLeftIcon";
import SidebarRightIcon from "@hugeicons/core-free-icons/SidebarRightIcon";
import SourceCodeIcon from "@hugeicons/core-free-icons/SourceCodeIcon";
import Sun03Icon from "@hugeicons/core-free-icons/Sun03Icon";
import Task01Icon from "@hugeicons/core-free-icons/Task01Icon";
import Tick02Icon from "@hugeicons/core-free-icons/Tick02Icon";
import UserGroupIcon from "@hugeicons/core-free-icons/UserGroupIcon";
import Wrench01Icon from "@hugeicons/core-free-icons/Wrench01Icon";

// The icon set of the homepage and the console.
const ICONS = {
  arrow: ArrowRight02Icon,
  back: ArrowLeft02Icon,
  book: BookOpen01Icon,
  branch: GitBranchIcon,
  browser: BrowserIcon,
  bug: Bug01Icon,
  card: CreditCardIcon,
  chat: BubbleChatIcon,
  check: Tick02Icon,
  chevron: ArrowRight01Icon,
  clock: Clock01Icon,
  close: Cancel01Icon,
  code: SourceCodeIcon,
  computer: ComputerIcon,
  copy: Copy01Icon,
  database: Database01Icon,
  done: CheckmarkCircle02Icon,
  down: ArrowDown01Icon,
  edit: PencilEdit02Icon,
  folder: Folder01Icon,
  gauge: DashboardSpeed02Icon,
  hash: HashtagIcon,
  home: Home01Icon,
  info: InformationCircleIcon,
  key: Key01Icon,
  laptop: LaptopIcon,
  left: SidebarLeftIcon,
  mail: Mail01Icon,
  menu: Menu01Icon,
  moon: Moon02Icon,
  page: File02Icon,
  people: UserGroupIcon,
  play: PlayCircleIcon,
  plug: Plug01Icon,
  pull: GitPullRequestIcon,
  right: SidebarRightIcon,
  rocket: Rocket01Icon,
  search: Search01Icon,
  server: ServerStack01Icon,
  sun: Sun03Icon,
  task: Task01Icon,
  terminal: ComputerTerminal01Icon,
  wrench: Wrench01Icon,
};
export type IconName = keyof typeof ICONS;

export function Icon({
  name,
  className = "size-4",
}: {
  name: IconName;
  className?: string;
}) {
  return (
    <HugeiconsIcon
      icon={ICONS[name]}
      size="100%"
      strokeWidth={1.5}
      className={`shrink-0 ${className}`}
      aria-hidden="true"
    />
  );
}

/** GitHub's mark, from Simple Icons (CC0). */
export const GithubMark = () => (
  <svg
    viewBox="0 0 24 24"
    className="size-[1.125rem] shrink-0"
    fill="currentColor"
    aria-hidden="true"
  >
    <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
  </svg>
);
