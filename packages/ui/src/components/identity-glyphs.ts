import ActivityIcon from '@lucide/svelte/icons/activity';
import BinaryIcon from '@lucide/svelte/icons/binary';
import BoxIcon from '@lucide/svelte/icons/box';
import BrainCircuitIcon from '@lucide/svelte/icons/brain-circuit';
import ChartNoAxesColumnIcon from '@lucide/svelte/icons/chart-no-axes-column';
import CircuitBoardIcon from '@lucide/svelte/icons/circuit-board';
import CloudIcon from '@lucide/svelte/icons/cloud';
import CommandIcon from '@lucide/svelte/icons/command';
import ContainerIcon from '@lucide/svelte/icons/container';
import CookieIcon from '@lucide/svelte/icons/cookie';
import CpuIcon from '@lucide/svelte/icons/cpu';
import DatabaseIcon from '@lucide/svelte/icons/database';
import FilePenLineIcon from '@lucide/svelte/icons/file-pen-line';
import FishIcon from '@lucide/svelte/icons/fish';
import GaugeIcon from '@lucide/svelte/icons/gauge';
import GemIcon from '@lucide/svelte/icons/gem';
import HardDriveIcon from '@lucide/svelte/icons/hard-drive';
import HexagonIcon from '@lucide/svelte/icons/hexagon';
import KeyRoundIcon from '@lucide/svelte/icons/key-round';
import LaptopIcon from '@lucide/svelte/icons/laptop';
import MonitorIcon from '@lucide/svelte/icons/monitor';
import NetworkIcon from '@lucide/svelte/icons/network';
import NotebookPenIcon from '@lucide/svelte/icons/notebook-pen';
import PanelsTopLeftIcon from '@lucide/svelte/icons/panels-top-left';
import RabbitIcon from '@lucide/svelte/icons/rabbit';
import ServerIcon from '@lucide/svelte/icons/server';
import ShellIcon from '@lucide/svelte/icons/shell';
import ShipWheelIcon from '@lucide/svelte/icons/ship-wheel';
import SparklesIcon from '@lucide/svelte/icons/sparkles';
import SquareChevronRightIcon from '@lucide/svelte/icons/square-chevron-right';
import SquareCodeIcon from '@lucide/svelte/icons/square-code';
import SquareTerminalIcon from '@lucide/svelte/icons/square-terminal';
import TerminalIcon from '@lucide/svelte/icons/terminal';
import type { LucideIcon } from '@lucide/svelte';

export const glyphs: Readonly<Record<string, LucideIcon>> = {
	'server': ServerIcon,
	'desktop': MonitorIcon,
	'laptop': LaptopIcon,
	'mini-pc': CpuIcon,
	'nas': HardDriveIcon,
	'raspberry-pi': CircuitBoardIcon,
	'vm': BoxIcon,
	'container': ContainerIcon,
	'cloud': CloudIcon,
	'database': DatabaseIcon,
	'network': NetworkIcon,
	'macos': CommandIcon,
	'windows': PanelsTopLeftIcon,
	'claude': BrainCircuitIcon,
	'codex': SquareCodeIcon,
	'gemini': GemIcon,
	'ai': SparklesIcon,
	'fish': FishIcon,
	'zsh': ShellIcon,
	'pwsh': SquareChevronRightIcon,
	'cmd': TerminalIcon,
	'terminal': SquareTerminalIcon,
	'ssh': KeyRoundIcon,
	'docker': ContainerIcon,
	'kubectl': ShipWheelIcon,
	'tmux': PanelsTopLeftIcon,
	'python': BinaryIcon,
	'node': HexagonIcon,
	'bun': CookieIcon,
	'go': RabbitIcon,
	'top': ActivityIcon,
	'htop': ChartNoAxesColumnIcon,
	'btop': GaugeIcon,
	'emacs': NotebookPenIcon,
	'nano': FilePenLineIcon,
	powershell: SquareChevronRightIcon,
};
