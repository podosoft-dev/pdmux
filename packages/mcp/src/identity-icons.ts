import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { ToolResult } from "./confirm.js";

/**
 * The pictures a server administrator puts in place of the product's icons (docs/IDENTITY-ICONS.md). Each tool is
 * one REST route: anybody reads the list, only a server administrator with an admin token changes it.
 */
export const PDMUX_IDENTITY_ICON_READ_TOOLS = ["identity_icons_list"] as const;
export const PDMUX_IDENTITY_ICON_ADMIN_TOOLS = ["identity_icon_set", "identity_icon_reset"] as const;

/** The icons that may be replaced, as `REPLACEABLE_ICON_KEYS` of the product lists them. */
const KEYS = "linux, macos, windows, ubuntu, debian, fedora, centos, rocky, almalinux, arch, alpine, opensuse, rhel, linuxmint, raspbian, bash, zsh, fish, pwsh, powershell, cmd, nu, ksh, mksh, dash, tcsh, csh, ash, sh, elvish, xonsh, claude, codex, opencode, gemini, vim, nvim, nano, emacs, git, ssh, docker, kubectl, tmux, python, node, bun, go, top, htop, btop";

export type IdentityIconTheme = "light" | "dark";

export interface IdentityIconBrief {
  key: string;
  theme: IdentityIconTheme;
  imageId: string;
}

export interface PdmuxIdentityIconGateway {
  identityIcons(): Promise<{ replaceable: string[]; icons: IdentityIconBrief[] }>;
  identityIconSet(key: string, theme: IdentityIconTheme, image: string): Promise<IdentityIconBrief>;
  /** Without a theme both pictures go, as the settings page's reset does. */
  identityIconReset(key: string, theme?: IdentityIconTheme): Promise<{ key: string; removed: IdentityIconTheme[] }>;
}

const THEME = z.enum(["light", "dark"]);
const KEY = z.string().max(64).describe("An icon from identity_icons_list's replaceable");

export function registerIdentityIconTools(server: McpServer, gateway: PdmuxIdentityIconGateway, admin: boolean, call: (body: () => Promise<unknown>) => Promise<ToolResult>): void {
  server.registerTool(
    "identity_icons_list",
    {
      description: "The icons of systems, shells, AI programs and programs that can be replaced on this server, and which have a picture in place of the product's, for light or dark screens. Never the pictures themselves. Read-only, any tier.",
      inputSchema: {},
    },
    () => call(() => gateway.identityIcons()),
  );
  if (!admin) return;
  const note = "It changes the icon for everyone on the server, so do it only when the person asked for it. The token's person must be a server administrator (ADMIN_REQUIRED).";
  server.registerTool(
    "identity_icon_set",
    {
      description: `Put a picture in place of one icon. key is one of: ${KEYS}. theme light is the general picture; dark is an optional second one for dark screens. image is a data:image/png;base64 URL of at most 128 by 128 pixels. Whoever uploads a logo is responsible for the right to show it. ${note} Admin tier.`,
      inputSchema: { key: KEY, theme: THEME.default("light"), image: z.string().max(131_200) },
    },
    ({ key, theme, image }) => call(() => gateway.identityIconSet(key, theme, image)),
  );
  server.registerTool(
    "identity_icon_reset",
    {
      description: `Put an icon back to the product's own. Without theme both pictures are removed; theme dark removes only the dark one. ${note} Admin tier.`,
      inputSchema: { key: KEY, theme: THEME.optional() },
    },
    ({ key, theme }) => call(() => gateway.identityIconReset(key, theme)),
  );
}
