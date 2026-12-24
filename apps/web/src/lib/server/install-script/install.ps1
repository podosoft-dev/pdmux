# pdmux host agent installer for Windows
#
#   $env:PDMUX_CODE = 'pdmxe_...'; irm https://<pdmux-origin>/install.ps1 | iex
#
# This file is NOT a static asset. The server renders it per request and bakes in its own
# public origin, the agent version it publishes and the sha256 of the Windows build
# (apps/web/src/lib/server/install-script/render.ts). Read it before you run it.
#
# It downloads the agent into a new folder, VERIFIES its sha256, and runs
# `pdmux-agent install`, which redeems the enrollment code, writes the config file for this
# account alone, registers the scheduled task and starts it. The long-lived host token never
# passes through this script. There is no way to skip the checksum.
#
# Options, as environment variables because `iex` takes no arguments:
#   PDMUX_CODE      Enrollment code from the dashboard. Leave it out to upgrade in place.
#   PDMUX_AT        boot (the default; needs an administrator) or logon.
#   PDMUX_INSTANCE  Name of a second agent beside the one that is installed.
#
# Everything is inside one script block, so that a download that was cut off runs nothing,
# and so that nothing it sets stays in the PowerShell window it was pasted into.
& {
  $ErrorActionPreference = 'Stop'
  # Windows PowerShell 5.1 draws a progress bar that makes a download many times slower.
  $ProgressPreference = 'SilentlyContinue'

  $origin = '@@ORIGIN@@'
  $version = '@@VERSION@@'
  # pdmux:artifacts:begin
  $artifactPath = '/agent/0.0.0/pdmux-agent-windows-amd64.exe'
  $artifactSha256 = '0000000000000000000000000000000000000000000000000000000000000000'
  # pdmux:artifacts:end

  $code = $env:PDMUX_CODE
  $at = $env:PDMUX_AT
  $instance = $env:PDMUX_INSTANCE
  # The code is a credential: what starts from this window must not inherit it.
  Remove-Item Env:PDMUX_CODE -ErrorAction SilentlyContinue

  # `throw` and not `exit`, which would close the window with the message in it.
  if ($env:OS -ne 'Windows_NT') { throw 'install.ps1: this installer is for Windows. On Linux and macOS use install.sh.' }
  # A 32-bit PowerShell sees x86; the second variable is the real architecture then.
  $architecture = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  if ($architecture -ne 'AMD64') { throw "install.ps1: no pdmux-agent build is published for Windows on $architecture." }

  $name = 'agent.json'
  if ($instance) { $name = "agent-$instance.json" }
  $config = Join-Path $env:USERPROFILE ".config\pdmux\$name"
  $installed = Test-Path -LiteralPath $config
  if (-not $code -and -not $installed) {
    throw "install.ps1: a first install needs an enrollment code. Take one from the dashboard and set `$env:PDMUX_CODE."
  }

  $folder = Join-Path ([IO.Path]::GetTempPath()) ('pdmux-install-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $folder | Out-Null
  try {
    # This account and SYSTEM only: what is checked below must be what runs, also where the
    # temporary folder is one that other accounts write to.
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    & "$env:SystemRoot\System32\icacls.exe" $folder /inheritance:r /grant:r "*${me}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'install.ps1: cannot keep the download folder to this account, so nothing was installed.' }
    if (Get-ChildItem -LiteralPath $folder -Force) { throw 'install.ps1: another program wrote to the download folder, so nothing was installed.' }
    $file = Join-Path $folder 'pdmux-agent.exe'
    Write-Host "==> Downloading pdmux-agent $version"
    # 5.1 offers TLS 1.0 first on an older Windows.
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -UseBasicParsing -Uri ($origin + $artifactPath) -OutFile $file
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash
    if ($actual -ne $artifactSha256) {
      throw "install.ps1: the download does not match its checksum, so nothing was installed. Expected $artifactSha256, got $actual."
    }

    Write-Host '==> Installing'
    $arguments = @('install')
    if ($installed) { $arguments += @('--config', $config) }
    if ($code) { $arguments += @('--server', $origin, '--code', $code) }
    if ($at) { $arguments += @('--at', $at) }
    if ($instance) { $arguments += @('--instance', $instance) }
    & $file @arguments
    if ($LASTEXITCODE -ne 0) { throw "install.ps1: the install did not finish (exit $LASTEXITCODE); see the message above." }
  } finally {
    Remove-Item -LiteralPath $folder -Recurse -Force -ErrorAction SilentlyContinue
  }
}
