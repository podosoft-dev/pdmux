import type { LucideIcon } from "@lucide/svelte";
import BellIcon from "@lucide/svelte/icons/bell";
import BlocksIcon from "@lucide/svelte/icons/blocks";
import BookmarkIcon from "@lucide/svelte/icons/bookmark";
import ArrowRightLeftIcon from "@lucide/svelte/icons/arrow-right-left";
import BotIcon from "@lucide/svelte/icons/bot";
import BrushCleaningIcon from "@lucide/svelte/icons/brush-cleaning";
import ClockIcon from "@lucide/svelte/icons/clock";
import FlagIcon from "@lucide/svelte/icons/flag";
import TagsIcon from "@lucide/svelte/icons/tags";
import FlagOffIcon from "@lucide/svelte/icons/flag-off";
import KeyboardIcon from "@lucide/svelte/icons/keyboard";
import ListChecksIcon from "@lucide/svelte/icons/list-checks";
import GitBranchIcon from "@lucide/svelte/icons/git-branch";
import ScaleIcon from "@lucide/svelte/icons/scale";
import ScanSearchIcon from "@lucide/svelte/icons/scan-search";
import GlobeIcon from "@lucide/svelte/icons/globe";
import HandHelpingIcon from "@lucide/svelte/icons/hand-helping";
import HourglassIcon from "@lucide/svelte/icons/hourglass";
import LogOutIcon from "@lucide/svelte/icons/log-out";
import MessageSquareIcon from "@lucide/svelte/icons/message-square";
import MonitorIcon from "@lucide/svelte/icons/monitor";
import PowerIcon from "@lucide/svelte/icons/power";
import PlayIcon from "@lucide/svelte/icons/play";
import RepeatIcon from "@lucide/svelte/icons/repeat";
import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
import TerminalIcon from "@lucide/svelte/icons/terminal";
import TimerIcon from "@lucide/svelte/icons/timer";
import UserCheckIcon from "@lucide/svelte/icons/user-check";
import WebhookIcon from "@lucide/svelte/icons/webhook";
import FileSearchIcon from "@lucide/svelte/icons/file-search";
import SearchCheckIcon from "@lucide/svelte/icons/search-check";
import TicketCheckIcon from "@lucide/svelte/icons/ticket-check";
import ZapIcon from "@lucide/svelte/icons/zap";

/** One lucide icon per node type, for the graph, the palette, the sheet and the list's trigger column. */
export type NodeIcon = LucideIcon;

export const NODE_ICONS: Readonly<Record<string, NodeIcon>> = {
  "block.call": BlocksIcon,
  "trigger.manual": PlayIcon,
  "trigger.schedule": ClockIcon,
  "trigger.webhook": WebhookIcon,
  "trigger.event": ZapIcon,
  "session.look": ScanSearchIcon,
  "session.pick": SquareTerminalIcon,
  "agent.start": BotIcon,
  "agent.prompt": MessageSquareIcon,
  "agent.answer": KeyboardIcon,
  "agent.wait": HourglassIcon,
  "agent.task": ListChecksIcon,
  "agent.judge": ScaleIcon,
  "agent.run": TerminalIcon,
  "agent.stop": PowerIcon,
  "session.screen": MonitorIcon,
  "session.check": ListChecksIcon,
  "lease.release": LogOutIcon,
  "host.exec": TerminalIcon,
  approval: UserCheckIcon,
  notify: BellIcon,
  handoff: HandHelpingIcon,
  condition: GitBranchIcon,
  delay: TimerIcon,
  "http.request": GlobeIcon,
  "issue.find": SearchCheckIcon,
  "issue.move": ArrowRightLeftIcon,
  "subject.set": BookmarkIcon,
  "issue.get": FileSearchIcon,
  "issue.update": TicketCheckIcon,
  "cleanup.start": BrushCleaningIcon,
  repeat: RepeatIcon,
  "claim.set": FlagIcon,
  "claim.check": ScanSearchIcon,
  "claim.release": FlagOffIcon,
  "session.tag": TagsIcon,
};

export function nodeIcon(type: string): NodeIcon {
  return NODE_ICONS[type] ?? PlayIcon;
}
