# Install on Windows

Use a Windows x64 desktop. Download `pdmux-<version>-win-x64.exe` and
`DESKTOP-SHA256SUMS` from the same
[official release](https://github.com/podosoft-dev/pdmux/releases/latest).
This is an NSIS installer; there is no separate MSI or WebView2 setup.

## Verify and install

In PowerShell, check the file you downloaded (replace the filename):

```powershell
Get-FileHash -Algorithm SHA256 ".\pdmux-<version>-win-x64.exe"
```

Compare the result with that exact filename in `DESKTOP-SHA256SUMS`.
Quit an existing pdmux from its tray menu, run the installer, and choose the
installation directory in the wizard. The embedded local stack starts on first
launch; there is no database service to install.

Windows releases are unsigned. If SmartScreen displays **Windows protected your
PC**, use **More info → Run anyway** only for the verified official installer.
Do not disable SmartScreen or antivirus globally. Organization policy can require
an administrator to approve an unsigned application.

## Data and updates

Data and backups are stored in `%APPDATA%\pdmux-desktop`. Use **Create backup** from the
tray menu before a manual upgrade. Re-run the new installer to replace the app;
keep the data directory. Closing the window normally leaves pdmux in the tray;
use **Quit** to stop the embedded services.

The desktop shows this computer's own terminals while it is open. To see the computer from
another pdmux server, or without the desktop, install the host agent.

## Host agent

Add a host in the dashboard, choose **Windows**, and run the command it shows in PowerShell
opened with **Run as administrator**:

```powershell
$env:PDMUX_CODE='pdmxe_...'; irm https://<your-pdmux>/install.ps1 | iex
```

The script checks the SHA-256 of the agent before it runs it. Windows on x64 is supported;
the terminal needs Windows 10 1809 or Windows Server 2019, or newer.

| | |
|---|---|
| Account | The one that runs the command, in its own folders |
| Start | The scheduled task `pdmux-agent`, when Windows starts, before anyone signs in. No password is stored |
| Program | `%USERPROFILE%\.local\bin\pdmux-agent.exe` |
| Config, with the host token | `%USERPROFILE%\.config\pdmux\agent.json`, open to this account and SYSTEM only |
| State and log | `%USERPROFILE%\.local\state\pdmux`, `agent.log` in it |

- **Without administrator rights** set `$env:PDMUX_AT='logon'` as well. The agent then starts
  when this account signs in and ends when it signs out.
- An agent that starts with Windows runs in the background session: a window that a program
  opens from its terminals is not shown on the desktop. When the account is an administrator, the
  terminals have administrator rights without asking, and a program of that account that replaces
  `pdmux-agent.exe` gets them too. A start at sign-in has neither.
- **Restart and update.** The task runs a small supervisor, a copy of the agent, that starts the
  agent again whenever it ends. That is what lets the dashboard update it. Windows starts the
  supervisor again within five minutes if it was ended; to keep the agent stopped, disable the
  task. The supervisor itself is replaced only by running the install command again, which needs
  no code on a computer that is already installed. Open terminals go on through both.
- **Check** with `& "$env:USERPROFILE\.local\bin\pdmux-agent.exe" doctor`, and **remove** with
  `uninstall` in place of `doctor`, from the same kind of PowerShell the agent was installed in.
  The uninstall deletes the task, the programs, the config file and the state. Files of
  terminals that are still open stay, and it says where.
- An agent of your own arrangement, such as a hand-made task of the same name, is not replaced:
  the install stops and says so. Delete that task first, or install beside it with
  `$env:PDMUX_INSTANCE='<name>'`.

The agent on Windows reports CPU, memory, disk, uptime, listening ports, Git repositories and the
AI CLIs. Windows has no load average, and the page file is not reported as swap.

## Build locally

Install Git for Windows, Bun 1.4.4, Node LTS, and the Go version in `agent/go.mod`.
Run the [native build commands](README.md#build-without-publishing) in PowerShell.
The native Windows CI job produces the x64 EXE. Installer downloads and native
runtime verification are separate checks; see [troubleshooting](troubleshooting.md).
