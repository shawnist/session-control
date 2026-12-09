# Install LUNA MCP in ChatGPT on Windows (beta), from the copy the LUNA MCP Add On carries.
# "Install LUNA MCP for ChatGPT.cmd" runs this with -ExecutionPolicy Bypass, so nothing needs signing.
#
# 1. Unpacks the plugin (chatgpt-plugin.codexplugin, a zip) to %LOCALAPPDATA%\LUNA MCP\chatgpt-plugin.
# 2. Downloads the official Node.js named in its node-runtime.txt from nodejs.org, unmodified (signed by
#    the OpenJS Foundation), checks it against the SHA-256 recorded at build time, and keeps it in
#    %LOCALAPPDATA%\LUNA MCP\runtime. Skipped when that version is already there.
# 3. Finds the Codex that ships inside ChatGPT, then hands over to install-chatgpt.mjs (run with that
#    Node) for the launch config, the settings backup and the registration with ChatGPT.
# It stops before changing ChatGPT's settings if anything in 1 or 2 fails. ASCII only on purpose:
# Windows PowerShell 5.1 reads a script without a byte-order mark as the local code page.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'  # the progress bar makes Invoke-WebRequest very slow
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$support = Join-Path $env:LOCALAPPDATA 'LUNA MCP'
$dest = Join-Path $support 'chatgpt-plugin'
$tmp = Join-Path $env:TEMP ('luna-mcp-' + [guid]::NewGuid().ToString('N'))

function Finish([int]$code) {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  Write-Host ''
  Read-Host 'Press Enter to close' | Out-Null
  exit $code
}
function Fail([string]$why) {
  Write-Host ''
  Write-Host "Not installed: $why" -ForegroundColor Red
  Finish 1
}

Write-Host 'LUNA MCP -> ChatGPT (beta)'
Write-Host ''
try {
  # 1. The plugin. Expand-Archive only takes a .zip name, so copy it to one first.
  $archive = Join-Path $here 'chatgpt-plugin.codexplugin'
  if (-not (Test-Path -LiteralPath $archive)) { Fail "the plugin isn't next to this installer ($archive)." }
  New-Item -ItemType Directory -Force -Path $support, $tmp | Out-Null
  $zip = Join-Path $tmp 'plugin.zip'
  Copy-Item -LiteralPath $archive -Destination $zip
  Expand-Archive -LiteralPath $zip -DestinationPath (Join-Path $tmp 'plugin') -Force
  $unpacked = Join-Path $tmp 'plugin\chatgpt-plugin'
  if (-not (Test-Path -LiteralPath (Join-Path $unpacked '.agents\plugins\marketplace.json'))) { Fail "couldn't unpack the plugin." }
  if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }
  Move-Item -LiteralPath $unpacked -Destination $dest
  Write-Host '[ok] Plugin copied'

  # 2. Node.js, the official release for this PC.
  $spec = Get-Content -LiteralPath (Join-Path $dest 'node-runtime.txt')
  $version = ''
  foreach ($l in $spec) { if ($l -like 'version *') { $version = ($l -split ' ')[1] } }
  $arch = 'x64'
  if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { $arch = 'arm64' }
  $line = ''
  foreach ($l in $spec) { if ($l -like "win-$arch *") { $line = $l } }
  if (-not $version -or -not $line) { Fail "node-runtime.txt names no Node.js for this PC (win-$arch)." }
  $parts = $line -split ' '
  $file = $parts[1]
  $sha = $parts[2]
  $bytes = [int64]$parts[3]
  $runtimes = Join-Path $support 'runtime'
  $runtime = Join-Path $runtimes "node-$version-win-$arch"
  $node = Join-Path $runtime 'node.exe'
  $have = ''
  if (Test-Path -LiteralPath $node) { try { $have = (& $node --version) } catch { $have = '' } }
  if ($have -eq $version) {
    Write-Host "[ok] Node.js $version already downloaded"
  } else {
    $mb = [math]::Round($bytes / 1MB)
    Write-Host "... Downloading Node.js $version from nodejs.org (about $mb MB)"
    $dl = Join-Path $tmp $file
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/$version/$file" -OutFile $dl
    } catch {
      Fail "couldn't download Node.js. Check your internet connection and run this again."
    }
    $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $dl).Hash.ToLower()
    if ($got -ne $sha) { Fail "the Node.js download didn't match its published checksum. Nothing was installed." }
    Expand-Archive -LiteralPath $dl -DestinationPath (Join-Path $tmp 'node') -Force
    New-Item -ItemType Directory -Force -Path $runtimes | Out-Null
    if (Test-Path -LiteralPath $runtime) { Remove-Item -LiteralPath $runtime -Recurse -Force }
    Move-Item -LiteralPath (Join-Path $tmp ('node\' + [IO.Path]::GetFileNameWithoutExtension($file))) -Destination $runtime
    if ((& $node --version) -ne $version) { Fail "the downloaded Node.js doesn't run on this PC." }
    Write-Host "[ok] Downloaded Node.js $version from nodejs.org, checked"
    # Older Node.js copies this installer downloaded.
    Get-ChildItem -LiteralPath $runtimes -Directory | Where-Object { $_.FullName -ne $runtime } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  }

  # 3. The Codex inside ChatGPT: the Store app's folder, or a per-user or per-machine install.
  $codex = ''
  $roots = @()
  $pkg = Get-AppxPackage -Name '*ChatGPT*' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($pkg) { $roots += $pkg.InstallLocation }
  $roots += (Join-Path $env:LOCALAPPDATA 'Programs\ChatGPT')
  $roots += (Join-Path $env:ProgramFiles 'ChatGPT')
  foreach ($r in $roots) {
    if (-not $codex -and $r -and (Test-Path -LiteralPath $r)) {
      $hit = Get-ChildItem -LiteralPath $r -Recurse -Filter 'codex.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($hit) { $codex = $hit.FullName }
    }
  }

  # The rest in Node. "--name=value" keeps an empty value from being dropped.
  & $node (Join-Path $dest 'install-chatgpt.mjs') "--plugin=$dest" "--node=$node" "--codex=$codex"
  if ($LASTEXITCODE -ne 0) { Finish 1 }
  Finish 0
} catch {
  Fail $_.Exception.Message
}
