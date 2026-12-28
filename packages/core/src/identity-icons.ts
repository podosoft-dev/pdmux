/** Stable asset keys, never URLs or filesystem paths supplied by a host. */
const systems = {
	linux: 'Linux', macos: 'macOS', windows: 'Windows', ubuntu: 'Ubuntu', debian: 'Debian',
	fedora: 'Fedora', centos: 'CentOS', rocky: 'Rocky Linux', almalinux: 'AlmaLinux',
	arch: 'Arch Linux', alpine: 'Alpine Linux', opensuse: 'openSUSE', rhel: 'Red Hat Enterprise Linux',
	linuxmint: 'Linux Mint', raspbian: 'Raspberry Pi OS',
};
const devices = {
	server: 'Server', desktop: 'Desktop', laptop: 'Laptop', 'mini-pc': 'Mini PC', nas: 'NAS',
	'raspberry-pi': 'Raspberry Pi', vm: 'VM', container: 'Container', cloud: 'Cloud', database: 'Database', network: 'Network',
};
export const HOST_ICON_KEYS: readonly string[] = Object.freeze([...Object.keys(systems), ...Object.keys(devices)]);
const shells = {
	bash: 'Bash', zsh: 'Zsh', fish: 'fish', pwsh: 'PowerShell', powershell: 'Windows PowerShell',
	cmd: 'CMD', nu: 'Nushell', ksh: 'Ksh', mksh: 'MirBSD Korn Shell', dash: 'Dash',
	tcsh: 'Tcsh', csh: 'Csh', ash: 'Ash', sh: 'Sh', elvish: 'Elvish', xonsh: 'Xonsh',
};
const ai = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', gemini: 'Gemini CLI' };
const programs = {
	vim: 'Vim', nvim: 'Neovim', nano: 'Nano', emacs: 'Emacs', git: 'Git', ssh: 'SSH',
	docker: 'Docker', kubectl: 'Kubernetes', tmux: 'tmux', python: 'Python', node: 'Node.js',
	bun: 'Bun', go: 'Go', top: 'top', htop: 'htop', btop: 'btop',
};
const names: Record<string, string> = { ...systems, ...devices, ...shells, ...ai, ...programs };

/** The icons a server administrator may replace with a picture: systems, shells, AI programs and programs, not device kinds. */
export const REPLACEABLE_ICON_KEYS: readonly string[] = Object.freeze(
	[systems, shells, ai, programs].flatMap((group) => Object.keys(group)),
);

export function iconLabel(key: string): string {
	return Object.hasOwn(names, key) ? names[key]! : '';
}

export interface HostIdentity {
	icon: string;
	src?: string | null;
}

export interface HostIconInfo {
	os?: string | null;
	distributionId?: string | null;
	iconMode?: string | null;
	iconKey?: string | null;
	iconImageId?: string | null;
}

/** Also used as the fallback when a custom picture is missing. */
export function hostIconKey(host: HostIconInfo): string {
	if (host.iconMode === 'preset' && host.iconKey && HOST_ICON_KEYS.includes(host.iconKey)) return host.iconKey;
	switch (host.os?.toLowerCase()) {
		case 'darwin':
		case 'macos': return 'macos';
		case 'windows': return 'windows';
		case 'linux': {
			const id = host.distributionId?.toLowerCase() ?? '';
			if (id === 'opensuse-leap' || id === 'opensuse-tumbleweed') return 'opensuse';
			return id !== 'windows' && id !== 'macos' && Object.hasOwn(systems, id) ? id : 'linux';
		}
		default: return 'server';
	}
}

export interface SessionIconInfo {
	shell?: string;
	foregroundProgram?: string;
	activity?: { profile?: string; program?: string; state?: string } | null;
}

function executable(value?: string): string {
	const name = (value ?? '').toLowerCase().replace(/\.exe$/, '');
	if (/^python[23](\.\d+)?$/.test(name)) return 'python';
	if (name === 'nodejs') return 'node';
	if (name === 'neovim') return 'nvim';
	return name;
}

/** Presentation only. Never feed these hints back into session control or activity state. */
export function sessionIconKey(session: SessionIconInfo | null | undefined, online = true): string {
	if (!session || !online) return 'terminal';
	const profile = session.activity?.profile;
	if (profile) return Object.hasOwn(ai, profile) ? profile : 'ai';
	const name = executable(session.foregroundProgram || session.activity?.program);
	if (Object.hasOwn(ai, name) || Object.hasOwn(programs, name) || Object.hasOwn(shells, name)) return name;
	const shell = executable(session.shell);
	return Object.hasOwn(shells, shell) ? shell : 'terminal';
}
