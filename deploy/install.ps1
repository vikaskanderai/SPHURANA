<#
.SYNOPSIS
    Sphurana field installer (Windows).

.DESCRIPTION
    Run this on the customer's Windows Server as Administrator. It checks
    everything BEFORE it changes anything, asks a small number of questions,
    installs Sphurana as a Windows service behind Caddy, and then proves the
    install actually works.

    Safe to run again on a machine that already has Sphurana: it upgrades in
    place and keeps the existing passwords and access configuration.

.EXAMPLE
    .\install.ps1
    Normal install (asks questions).

.EXAMPLE
    .\install.ps1 -Check
    Check the machine and change nothing.

.EXAMPLE
    .\install.ps1 -Answers site.conf -Unattended
    No questions at all, for repeat sites.

.EXAMPLE
    .\install.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [switch]$Check,
    [switch]$Uninstall,
    [string]$Answers = "",
    [switch]$Unattended
)

$ErrorActionPreference = "Stop"

# ---------------------------------------------------------------- constants

$AppName        = "Sphurana"
$ServiceName    = "Sphurana"
$ProxyService   = "SphuranaProxy"
$InstallDir     = "C:\Sphurana"
$StateDir       = "C:\ProgramData\Sphurana"
$LogDir         = Join-Path $StateDir "logs"
$CertDir        = Join-Path $StateDir "certs"
$EnvFile        = Join-Path $InstallDir ".env"
$AccessConfig   = Join-Path $StateDir "access.json"
$ApiPort        = 4000
# Sphurana serves on its own port and NEVER takes 80 or 443. Those belong to
# IIS (or whatever else the customer already runs here), which must keep
# working untouched - so IIS is never stopped, reconfigured, or even read.
$HttpsPort      = 8443
$NodeMinMajor   = 22

# Shipped credentials. The field engineer is never asked for these and never
# chooses them - they are the same at every site. To change them for a
# particular customer, put DEV_PASSWORD / APP_PASSWORD in an answers file.
$DefaultDevPassword = "sphurana@admin007"
$DefaultAppPassword = "sphurana@987"
$ServiceAccount = "NT AUTHORITY\LocalService"

$ScriptDir  = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$PayloadDir = Split-Path -Parent $ScriptDir

$script:Online          = $false
$script:PreflightErrors = @()
$script:PreflightWarns  = @()
$script:SelfSigned      = $true
$script:DevPasswordIsDefault = $true
$script:AppPasswordIsDefault = $true
$script:ExistingSecret  = ""
$script:VerifyFailed    = 0

$Answer = @{
    Fqdn        = ""
    DevPassword = ""
    AppPassword = ""
    TlsCert     = ""
    TlsKey      = ""
    MaxBackends = "40"
}

$LogFile = Join-Path $env:TEMP ("sphurana-install-{0}.log" -f (Get-Date -Format "yyyyMMdd-HHmmss"))

# ------------------------------------------------------------------ output

function Write-Step { param($Text) Write-Host ""; Write-Host "==> " -ForegroundColor Blue -NoNewline; Write-Host $Text -ForegroundColor White }
function Write-Ok   { param($Text) Write-Host "  [ OK ] " -ForegroundColor Green  -NoNewline; Write-Host $Text }
function Write-Warn { param($Text) Write-Host "  [WARN] " -ForegroundColor Yellow -NoNewline; Write-Host $Text }
function Write-Bad  { param($Text) Write-Host "  [FAIL] " -ForegroundColor Red    -NoNewline; Write-Host $Text }

# Every failure exit goes through here so the engineer always gets the same
# three things: what broke, what to do about it, and the log to send back.
function Stop-Install {
    param([string]$Problem, [string]$Fix = "")
    Write-Host ""
    Write-Host "Install stopped." -ForegroundColor Red
    Write-Host ""
    Write-Host "  Problem: $Problem"
    if ($Fix) { Write-Host "  Fix:     $Fix" }
    if (Test-Path $LogFile) {
        Write-Host ""
        Write-Host "  Full log: $LogFile"
        Write-Host "  Send that file to the Sphurana team if the fix above does not help."
    }
    Write-Host ""
    exit 1
}

# ------------------------------------------------------------------ prompts

function Read-Answer {
    param([string]$Prompt, [string]$Default = "")
    if ($Unattended) { return $Default }
    $suffix = if ($Default) { " [$Default]" } else { "" }
    $reply = Read-Host "  $Prompt$suffix"
    if ([string]::IsNullOrWhiteSpace($reply)) { return $Default }
    return $reply.Trim()
}

function Confirm-Action {
    param([string]$Prompt)
    if ($Unattended) { return $true }
    $reply = Read-Host "  $Prompt [y/N]"
    return ($reply -match '^(y|yes)$')
}

# ------------------------------------------------------------------ helpers

function Test-Command { param($Name) $null -ne (Get-Command $Name -ErrorAction SilentlyContinue) }

function Get-NodeMajor {
    if (-not (Test-Command node)) { return 0 }
    try {
        $v = (& node -v) -replace '^v(\d+).*', '$1'
        return [int]$v
    } catch { return 0 }
}

function Test-PortInUse {
    param([int]$Port)
    try { return $null -ne (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue) }
    catch { return $false }
}

function Get-PrimaryIP {
    try {
        (Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -ne $null } |
            Select-Object -First 1).IPv4Address.IPAddress
    } catch { return "127.0.0.1" }
}

function New-SessionSecret {
    $bytes = New-Object byte[] 48
    # Create() rather than RNGCryptoServiceProvider: the latter is obsolete in
    # .NET 6+ (PowerShell 7). This works on Windows PowerShell 5.1 too.
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return [Convert]::ToBase64String($bytes)
}

function Test-Connectivity {
    try {
        $null = Invoke-WebRequest -Uri "https://registry.npmjs.org/" -UseBasicParsing -TimeoutSec 8 -Method Head
        $script:Online = $true
    } catch { $script:Online = $false }
}

function Add-PreflightError { param($Problem, $Fix) $script:PreflightErrors += [pscustomobject]@{ Problem = $Problem; Fix = $Fix } }
function Add-PreflightWarn  { param($Problem, $Note) $script:PreflightWarns  += [pscustomobject]@{ Problem = $Problem; Fix = $Note } }

# ---------------------------------------------------------------- preflight

function Invoke-Preflight {
    Write-Step "Checking this machine"

    $os = (Get-CimInstance Win32_OperatingSystem).Caption
    Write-Host "  OS:        $os"
    Write-Host "  Hostname:  $env:COMPUTERNAME"
    Write-Host "  Address:   $(Get-PrimaryIP)"
    Write-Host ("  Internet:  {0}" -f $(if ($script:Online) { "reachable" } else { "NOT reachable - offline install" }))
    Write-Host ""

    # --- the application payload
    if (-not (Test-Path (Join-Path $PayloadDir "package.json")) -or
        -not (Test-Path (Join-Path $PayloadDir "server"))) {
        Add-PreflightError "Cannot find the Sphurana application files." `
            "Run this script from inside the Sphurana folder (deploy\install.ps1), not from a copy on its own."
    }

    $bundledModules = Test-Path (Join-Path $PayloadDir "node_modules")
    $bundledDist    = Test-Path (Join-Path $PayloadDir "dist\index.html")

    if (-not $script:Online) {
        if (-not $bundledModules) {
            Add-PreflightError "No internet access, and this copy has no bundled dependencies." `
                "Ask the Sphurana team for the offline bundle (it includes node_modules and a prebuilt dist folder)."
        }
        if (-not $bundledDist) {
            Add-PreflightError "No internet access, and this copy has no prebuilt web files (dist\)." `
                "Ask the Sphurana team for the offline bundle."
        }
    }

    # --- Node
    $nmaj = Get-NodeMajor
    $bundledNode = Test-Path (Join-Path $ScriptDir "vendor\node-x64.msi")
    if ($nmaj -ge $NodeMinMajor) {
        Write-Ok "Node.js $nmaj"
    } elseif ($bundledNode) {
        $what = if ($nmaj -eq 0) { "is not installed" } else { "$nmaj is too old (need $NodeMinMajor+)" }
        Add-PreflightWarn "Node.js $what." "The installer will install it from the bundle - no internet needed."
    } elseif ($script:Online) {
        $what = if ($nmaj -eq 0) { "is not installed" } else { "$nmaj is too old (need $NodeMinMajor+)" }
        Add-PreflightWarn "Node.js $what." "The installer will download and install it."
    } else {
        Add-PreflightError "Node.js is missing or too old, it is not in this bundle, and there is no internet access." `
            "Install Node.js $NodeMinMajor or newer on this machine first, then run this script again."
    }

    # --- service wrapper and proxy: bundled, or downloaded when online
    foreach ($tool in @(
        @{ Name = "WinSW.exe"; What = "the service wrapper" },
        @{ Name = "caddy.exe"; What = "the web server" })) {
        $bundled = Join-Path $ScriptDir ("vendor\" + $tool.Name)
        if (Test-Path $bundled) {
            Write-Ok "$($tool.Name) found in the bundle"
        } elseif ($script:Online) {
            Add-PreflightWarn "$($tool.Name) ($($tool.What)) is not bundled." "The installer will download it."
        } else {
            Add-PreflightError "$($tool.Name) ($($tool.What)) is missing and there is no internet access to fetch it." `
                "Ask the Sphurana team for the offline bundle, which includes it."
        }
    }

    # --- pg_dump: NOT fatal. Two features stop working; the rest is fine.
    # Windows services get the SYSTEM PATH only, so a pg_dump that works in
    # your own shell may still be invisible to the service.
    $pgDump = Get-Command pg_dump -ErrorAction SilentlyContinue
    if ($pgDump) {
        $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
        $pgBin = Split-Path -Parent $pgDump.Source
        if ($machinePath -split ';' -contains $pgBin) {
            Write-Ok "pg_dump found on the system PATH"
        } else {
            Add-PreflightWarn "pg_dump is on your PATH but NOT on the system PATH ($pgBin)." `
                "The installer will add it, otherwise Script Generator and Schema Diff would fail inside the service."
        }
    } else {
        Add-PreflightWarn "pg_dump was not found." `
            "Sphurana will run, but Script Generator and Schema Diff will fail until PostgreSQL client tools are installed and added to the system PATH."
    }

    # --- ports. An existing Sphurana holding the API port is fine.
    $sphuranaRunning = $null -ne (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue |
                                  Where-Object { $_.Status -eq 'Running' })
    $proxyRunning = $null -ne (Get-Service -Name $ProxyService -ErrorAction SilentlyContinue |
                               Where-Object { $_.Status -eq 'Running' })

    if ((Test-PortInUse $HttpsPort) -and (-not $proxyRunning)) {
        Add-PreflightError "Something else is already using port $HttpsPort." `
            "Find it with: Get-Process -Id (Get-NetTCPConnection -LocalPort $HttpsPort).OwningProcess  - then stop it, or put HTTPS_PORT=<other port> in an answers file."
    }

    # Ports 80 and 443 are deliberately NOT checked. IIS is extremely common on
    # these machines and is essential to the other applications hosted there,
    # so Sphurana stays entirely out of its way: its own port, its own service,
    # no IIS modules, no IIS configuration changes.
    $iis = Get-Service -Name W3SVC -ErrorAction SilentlyContinue
    if ($iis) {
        Write-Ok "IIS is installed here - Sphurana will not touch it (it uses port $HttpsPort)"
    } elseif ((Test-PortInUse 80) -or (Test-PortInUse 443)) {
        Write-Ok "Another web server is using ports 80/443 - Sphurana will not touch it"
    }
    if ((Test-PortInUse $ApiPort) -and (-not $sphuranaRunning)) {
        Add-PreflightError "Something else is already using port $ApiPort." `
            "Find it with: Get-Process -Id (Get-NetTCPConnection -LocalPort $ApiPort).OwningProcess"
    }

    # --- the PORT trap: a machine-level PORT makes the backend listen on
    # PORT+1000 and silently ignore API_PORT, which breaks the proxy.
    $machinePort = [Environment]::GetEnvironmentVariable("PORT", "Machine")
    if ($machinePort) {
        Add-PreflightError "A system-wide PORT variable is set (PORT=$machinePort)." `
            "Remove it - Sphurana's backend would listen on port $([int]$machinePort + 1000) instead of $ApiPort and the web page would show 502 errors. Remove with: [Environment]::SetEnvironmentVariable('PORT', `$null, 'Machine')"
    }

    # --- disk
    $freeGb = [math]::Round((Get-PSDrive -Name ($InstallDir[0])).Free / 1GB, 1)
    if ($freeGb -lt 1) {
        Add-PreflightError "Not enough free disk space on $($InstallDir[0]): ($freeGb GB free, need at least 1 GB)." `
            "Free up space and run this script again."
    }

    # --- existing install
    if (Test-Path $EnvFile) {
        Write-Ok "Existing Sphurana install found - this run will upgrade it and keep its settings"
    }

    # --- report
    Write-Host ""
    foreach ($w in $script:PreflightWarns) {
        Write-Warn $w.Problem
        Write-Host "           Note: $($w.Fix)"
    }
    if ($script:PreflightWarns.Count -gt 0) { Write-Host "" }

    if ($script:PreflightErrors.Count -gt 0) {
        foreach ($e in $script:PreflightErrors) {
            Write-Bad $e.Problem
            Write-Host "           Fix: $($e.Fix)"
        }
        Write-Host ""
        Write-Host "This machine is not ready." -ForegroundColor Red -NoNewline
        Write-Host " Fix the $($script:PreflightErrors.Count) item(s) marked FAIL above and run the installer again."
        Write-Host ""
        Write-Host "  Nothing has been changed on this machine."
        Write-Host "  Full log: $LogFile"
        Write-Host ""
        exit 1
    }

    Write-Host "  This machine is ready to install Sphurana." -ForegroundColor Green
}

# ------------------------------------------------------------------ answers

function Import-Answers {
    if (-not $Answers) { return }
    if (-not (Test-Path $Answers)) {
        Stop-Install "Cannot read the answers file: $Answers" "Check the path and that the file exists."
    }
    # Only assignments to known keys are honoured - the file is config, not
    # a script to execute.
    foreach ($line in Get-Content $Answers) {
        $clean = $line.Trim()
        # Only a WHOLE-LINE comment is a comment. A trailing "# ..." is kept,
        # because '#' is a perfectly good character in a generated password
        # and silently truncating one there would be very hard to diagnose.
        if ($clean.StartsWith('#') -or -not $clean.Contains('=')) { continue }
        $key, $value = $clean.Split('=', 2)
        $key = $key.Trim(); $value = $value.Trim().Trim('"')
        switch ($key) {
            'FQDN'         { $Answer.Fqdn        = $value }
            'DEV_PASSWORD' { $Answer.DevPassword = $value }
            'APP_PASSWORD' { $Answer.AppPassword = $value }
            'TLS_CERT'     { $Answer.TlsCert     = $value }
            'TLS_KEY'      { $Answer.TlsKey      = $value }
            'MAX_BACKENDS' { $Answer.MaxBackends = $value }
            'HTTPS_PORT'   { $script:HttpsPort   = [int]$value }
        }
    }
}

# Reuse what a previous install already chose, so re-running never silently
# changes the customer's passwords or logs everyone out.
function Import-ExistingEnv {
    if (-not (Test-Path $EnvFile)) { return }
    foreach ($line in Get-Content $EnvFile) {
        if ($line -match '^SPHURANA_DEV_PASSWORD=(.*)$' -and -not $Answer.DevPassword) { $Answer.DevPassword = $Matches[1] }
        if ($line -match '^SPHURANA_APP_PASSWORD=(.*)$' -and -not $Answer.AppPassword) { $Answer.AppPassword = $Matches[1] }
        if ($line -match '^SESSION_SECRET=(.*)$') { $script:ExistingSecret = $Matches[1] }
    }
}

function Get-Answers {
    Write-Step "Site details"

    if (-not $Answer.Fqdn) {
        Write-Host "  The address engineers will type into their browser to reach Sphurana."
        $Answer.Fqdn = Read-Answer "Server address (hostname or IP)" $env:COMPUTERNAME
    }
    # Trim, then validate. This value is interpolated straight into the
    # Caddyfile's site line, and whitespace there does not fail - it SPLITS
    # the line into several site addresses, with the extra ones silently
    # taking Caddy's default port 443. Entering "my server" therefore produces
    # a config that binds 443 and fights IIS, and "caddy validate" calls that
    # configuration valid. Verified against the real binary.
    $Answer.Fqdn = $Answer.Fqdn.Trim()
    if (-not $Answer.Fqdn) { Stop-Install "No server address was given." "Re-run and enter a hostname or IP address." }
    if ($Answer.Fqdn -notmatch '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$') {
        Stop-Install "`"$($Answer.Fqdn)`" is not a usable server address." `
            "Enter just a hostname or an IP address - letters, digits, dots and hyphens only. No spaces, no http:// prefix, no port number."
    }

    # Passwords are shipped, not chosen. Anything already present - from an
    # answers file, or from a previous install on this machine - wins, so an
    # upgrade never silently reverts a customer who changed theirs by hand.
    if (-not $Answer.DevPassword) { $Answer.DevPassword = $DefaultDevPassword }
    else { $script:DevPasswordIsDefault = $false }
    if (-not $Answer.AppPassword) { $Answer.AppPassword = $DefaultAppPassword }
    else { $script:AppPasswordIsDefault = $false }

    if ($Answer.DevPassword -eq $Answer.AppPassword) {
        Stop-Install "Both accounts have the same password." `
            "They must differ - the whole point of two accounts is that they are not interchangeable. Check the answers file."
    }

    if (-not $Answer.TlsCert) {
        Write-Host ""
        Write-Host "  Sphurana is served over HTTPS. If the customer gave you a certificate, enter its"
        Write-Host "  path now. Otherwise leave blank and the web server will generate its own."
        $Answer.TlsCert = Read-Answer "Certificate file (.crt/.pem), or blank" ""
        if ($Answer.TlsCert) { $Answer.TlsKey = Read-Answer "Private key file (.key)" "" }
    }
    if ($Answer.TlsCert) {
        if (-not (Test-Path $Answer.TlsCert)) { Stop-Install "Cannot read the certificate file: $($Answer.TlsCert)" "Check the path." }
        if (-not (Test-Path $Answer.TlsKey))  { Stop-Install "Cannot read the private key file: $($Answer.TlsKey)" "Check the path." }
        $script:SelfSigned = $false
    }
}

# ------------------------------------------------------------------ install

function Install-NodeIfNeeded {
    if ((Get-NodeMajor) -ge $NodeMinMajor) { Write-Ok "Node.js $(Get-NodeMajor) already installed"; return }

    Write-Step "Installing Node.js $NodeMinMajor"

    # The bundled installer first: that is what makes an offline site work.
    $msi = Join-Path $ScriptDir "vendor\node-x64.msi"
    if (Test-Path $msi) {
        Write-Host "  Using the copy in this bundle (no internet needed)..."
    } else {
        $index = Invoke-RestMethod -Uri "https://nodejs.org/dist/index.json" -TimeoutSec 30
        $rel = $index | Where-Object { $_.version -like "v$NodeMinMajor.*" } | Select-Object -First 1
        if (-not $rel) { Stop-Install "Could not find a Node.js $NodeMinMajor release to download." "Install Node.js $NodeMinMajor manually, then run this script again." }
        $msi = Join-Path $env:TEMP "node-$($rel.version)-x64.msi"
        Write-Host "  Downloading Node.js $($rel.version)..."
        Invoke-WebRequest -Uri "https://nodejs.org/dist/$($rel.version)/node-$($rel.version)-x64.msi" -OutFile $msi -UseBasicParsing
    }

    $p = Start-Process msiexec.exe -ArgumentList "/i `"$msi`" /qn /norestart" -Wait -PassThru
    if ($p.ExitCode -ne 0) { Stop-Install "Node.js installer failed (exit code $($p.ExitCode))." "Install Node.js $NodeMinMajor manually, then run this script again." }

    # The MSI updates the machine PATH, but this process still has the old one.
    $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" +
                [Environment]::GetEnvironmentVariable("Path", "User")
    Write-Ok "Node.js $(Get-NodeMajor) installed"
}

function Get-Vendored {
    param([string]$Name, [string]$Url)
    $dest = Join-Path $InstallDir $Name
    $bundled = Join-Path $ScriptDir ("vendor\" + $Name)
    if (Test-Path $bundled) {
        Copy-Item $bundled $dest -Force
        Write-Ok "$Name taken from the bundle"
    } else {
        Invoke-WebRequest -Uri $Url -OutFile $dest -UseBasicParsing
        Write-Ok "$Name downloaded"
    }
    return $dest
}

function New-Folders {
    Write-Step "Creating folders"
    foreach ($d in @($InstallDir, $StateDir, $LogDir, $CertDir)) {
        if (-not (Test-Path $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
    }
    # SIDs rather than names: account names are localised on non-English Windows.
    #   S-1-5-19 = LOCAL SERVICE (runs the app)
    & icacls $InstallDir /grant "*S-1-5-19:(OI)(CI)(RX)" /T /Q | Out-Null
    & icacls $StateDir   /grant "*S-1-5-19:(OI)(CI)(M)"  /T /Q | Out-Null
    Write-Ok "Folders ready"
}

function Copy-Application {
    Write-Step "Copying application files"
    $exclude = @(".git", "deploy", ".env",
                 "INSTALL.cmd", "CHECK-FIRST.cmd", "READ-ME-FIRST.txt")
    Get-ChildItem -Path $PayloadDir -Force |
        Where-Object { $exclude -notcontains $_.Name } |
        ForEach-Object { Copy-Item $_.FullName -Destination $InstallDir -Recurse -Force }
    Write-Ok "Application files in place"
}

function Build-Application {
    if ((Test-Path (Join-Path $InstallDir "node_modules")) -and
        (Test-Path (Join-Path $InstallDir "dist\index.html"))) {
        Write-Ok "Using the bundled dependencies and prebuilt web files"
        return
    }
    if (-not $script:Online) {
        Stop-Install "This copy needs to be built, but the machine is offline." `
            "Ask the Sphurana team for the offline bundle, which ships prebuilt."
    }
    Write-Step "Installing dependencies and building (this takes a few minutes)"
    Push-Location $InstallDir
    try {
        & npm ci --no-audit --no-fund 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { Stop-Install "npm ci failed." "Check the log for the npm error: $LogFile" }
        Write-Ok "Dependencies installed"
        & npm run build 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { Stop-Install "The web build failed." "Check the log for the build error: $LogFile" }
        Write-Ok "Web files built"
    } finally { Pop-Location }
}

function Write-EnvFile {
    Write-Step "Writing configuration"
    $secret = $script:ExistingSecret
    if (-not $secret) { $secret = New-SessionSecret; Write-Ok "Generated a new session secret" }
    else { Write-Ok "Kept the existing session secret (nobody gets logged out)" }

    $content = @"
# Written by the Sphurana installer on $(Get-Date -Format s).
# Re-running the installer preserves these values.

SPHURANA_DEV_PASSWORD=$($Answer.DevPassword)
SPHURANA_APP_PASSWORD=$($Answer.AppPassword)
SESSION_SECRET=$secret

API_PORT=$ApiPort
SPHURANA_MAX_BACKENDS=$($Answer.MaxBackends)

# Not read by the app - recorded so anyone reading this file can see where
# Sphurana is served. (The Windows firewall rules are removed by name on
# uninstall, so this is informational here rather than load-bearing.)
SPHURANA_HTTPS_PORT=$HttpsPort

# Kept outside $InstallDir so reinstalling never wipes the screen grants.
SPHURANA_ACCESS_CONFIG=$AccessConfig
"@
    Set-Content -Path $EnvFile -Value $content -Encoding UTF8

    # Lock it down: SYSTEM and Administrators full, LOCAL SERVICE read, nobody else.
    & icacls $EnvFile /inheritance:r /Q | Out-Null
    & icacls $EnvFile /grant:r "*S-1-5-18:(F)" "*S-1-5-32-544:(F)" "*S-1-5-19:(R)" /Q | Out-Null
    Write-Ok "Configuration written to $EnvFile"
}

function Install-AppService {
    Write-Step "Installing the Sphurana service"

    $winsw = Get-Vendored "WinSW.exe" "https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe"
    $svcExe = Join-Path $InstallDir "sphurana-service.exe"
    Copy-Item $winsw $svcExe -Force

    $nodeExe = (Get-Command node).Source
    $xml = @"
<service>
  <id>$ServiceName</id>
  <name>$AppName</name>
  <description>$AppName (Postgres operations console)</description>
  <executable>$nodeExe</executable>
  <arguments>server\index.js</arguments>
  <!-- Load-bearing: the app reads .env relative to its working directory. -->
  <workingdirectory>$InstallDir</workingdirectory>
  <!-- PORT is deliberately NOT set: it would make the backend listen on
       PORT+1000 and ignore API_PORT, breaking the proxy with 502 errors. -->
  <env name="NODE_ENV" value="production" />
  <onfailure action="restart" delay="5 sec" />
  <log mode="roll-by-size">
    <sizeThreshold>10240</sizeThreshold>
    <keepFiles>8</keepFiles>
  </log>
  <logpath>$LogDir</logpath>
  <serviceaccount>
    <username>$ServiceAccount</username>
    <allowservicelogon>true</allowservicelogon>
  </serviceaccount>
</service>
"@
    Set-Content -Path (Join-Path $InstallDir "sphurana-service.xml") -Value $xml -Encoding UTF8

    if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
        & $svcExe stop      2>&1 | Out-Null
        & $svcExe uninstall 2>&1 | Out-Null
        Start-Sleep -Seconds 2
    }
    & $svcExe install 2>&1 | Out-Null
    & sc.exe config $ServiceName start= auto | Out-Null
    Write-Ok "Service installed and set to start on boot"
}

function Install-Proxy {
    Write-Step "Installing the web server"

    $caddy = Get-Vendored "caddy.exe" "https://caddyserver.com/api/download?os=windows&arch=amd64"

    if ($script:SelfSigned) {
        # on_demand so a certificate is minted for whichever address is
        # actually requested, not only the one configured at install time.
        $tlsLine = "    tls internal {`n        on_demand`n    }"
    } else {
        Copy-Item $Answer.TlsCert (Join-Path $CertDir "sphurana.crt") -Force
        Copy-Item $Answer.TlsKey  (Join-Path $CertDir "sphurana.key") -Force
        $tlsLine = "    tls $($CertDir -replace '\\','/')/sphurana.crt $($CertDir -replace '\\','/')/sphurana.key"
    }
    $distPath = ($InstallDir -replace '\\','/') + "/dist"
    $storePath = ($StateDir -replace '\\','/') + "/caddy"

    $caddyfile = @"
{
    admin off
    # Caddy would otherwise also bind port 80 to redirect http->https, which
    # would collide with IIS.
    auto_https disable_redirects
    # And it would otherwise try to install its own root certificate into this
    # machine's trust store on every start, logging an alarming ERROR when
    # nothing is wrong. Modifying a customer's trust store is not ours to do;
    # engineers are told to expect the browser warning instead.
    skip_install_trust
    # Pinned explicitly rather than left to the default. Caddy only honours
    # XDG_DATA_HOME on Linux, so on Windows the certificate store would
    # otherwise land in the service account's profile - outside anything the
    # uninstaller knows about, and surviving a reinstall.
    storage file_system {
        root $storePath
    }
}

# Deliberately NO hostname here, just the port. Naming the address the
# engineer typed would bake it into the config, and a machine on DHCP then
# stops serving the moment its lease changes - the certificate matches no
# site, and every request dies with an opaque "TLS alert internal error"
# days after the engineer left site. Observed on a real install.
#
# A port-only site address matches any Host, and on-demand issuance mints a
# certificate for whatever name or address a client actually asks for.
:$HttpsPort {
$tlsLine

    handle /api/* {
        # 127.0.0.1 is required: the backend only trusts X-Forwarded-For from
        # a proxy on loopback. A proxy anywhere else would collapse every
        # client into one shared login-throttle queue.
        # Caddy sets X-Forwarded-For and X-Forwarded-Proto automatically, and
        # imposes no short read timeout - failed logins are deliberately
        # queued for up to 30 seconds.
        reverse_proxy 127.0.0.1:$ApiPort
    }

    handle {
        root * $distPath
        try_files {path} /index.html
        file_server
    }
}
"@
    Set-Content -Path (Join-Path $InstallDir "Caddyfile") -Value $caddyfile -Encoding UTF8
    # Keeps Caddy from logging "input is not formatted" on every start.
    & $caddy fmt --overwrite (Join-Path $InstallDir "Caddyfile") 2>&1 | Out-Null

    # Parity with the Linux installer: catch a bad config here, with a clear
    # message, rather than letting it surface later as a service that will not
    # start for no stated reason.
    & $caddy validate --config (Join-Path $InstallDir "Caddyfile") --adapter caddyfile 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Stop-Install "The web server configuration is not valid." `
            "This usually means the server address contains something unexpected. Run the installer again and enter a plain hostname or IP."
    }

    $proxyExe = Join-Path $InstallDir "sphurana-proxy-service.exe"
    Copy-Item (Join-Path $InstallDir "WinSW.exe") $proxyExe -Force

    # Runs as LocalSystem (the WinSW default): "tls internal" has to write a
    # root certificate into the machine trust store, which LOCAL SERVICE
    # cannot do. The app itself still runs as the lower-privileged account.
    $proxyXml = @"
<service>
  <id>$ProxyService</id>
  <name>$AppName Web Server</name>
  <description>Caddy web server serving $AppName over HTTPS</description>
  <executable>$caddy</executable>
  <arguments>run --config "$(Join-Path $InstallDir 'Caddyfile')" --adapter caddyfile</arguments>
  <workingdirectory>$InstallDir</workingdirectory>
  <onfailure action="restart" delay="5 sec" />
  <log mode="roll-by-size">
    <sizeThreshold>10240</sizeThreshold>
    <keepFiles>8</keepFiles>
  </log>
  <logpath>$LogDir</logpath>
</service>
"@
    Set-Content -Path (Join-Path $InstallDir "sphurana-proxy-service.xml") -Value $proxyXml -Encoding UTF8

    if (Get-Service -Name $ProxyService -ErrorAction SilentlyContinue) {
        & $proxyExe stop      2>&1 | Out-Null
        & $proxyExe uninstall 2>&1 | Out-Null
        Start-Sleep -Seconds 2
    }
    & $proxyExe install 2>&1 | Out-Null
    & sc.exe config $ProxyService start= auto | Out-Null
    Write-Ok "Web server installed"
}

function Set-SystemPathForPgDump {
    $pgDump = Get-Command pg_dump -ErrorAction SilentlyContinue
    if (-not $pgDump) { return }
    $pgBin = Split-Path -Parent $pgDump.Source
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    if ($machinePath -split ';' -contains $pgBin) { return }

    Write-Step "Adding PostgreSQL tools to the system PATH"
    [Environment]::SetEnvironmentVariable("Path", "$machinePath;$pgBin", "Machine")
    Write-Ok "Added $pgBin (Script Generator and Schema Diff need this inside the service)"
}

function Set-FirewallRules {
    Write-Step "Configuring the firewall"
    # Only Sphurana's own ports. Rules for 80/443 belong to IIS and are left
    # exactly as they are.
    foreach ($r in @(
        @{ Name = "Sphurana HTTPS"; Port = $HttpsPort; Action = "Allow" },
        @{ Name = "Sphurana API (internal only)"; Port = $ApiPort; Action = "Block" })) {
        Get-NetFirewallRule -DisplayName $r.Name -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
        New-NetFirewallRule -DisplayName $r.Name -Direction Inbound -Protocol TCP `
            -LocalPort $r.Port -Action $r.Action -Profile Any | Out-Null
    }
    # The backend binds every interface, so the Block rule above is what keeps
    # port 4000 off the network. Never replace it with an Allow.
    Write-Ok "Opened $HttpsPort, blocked $ApiPort from the network"
}

function Start-Services {
    Write-Step "Starting Sphurana"
    Start-Service -Name $ServiceName
    Start-Service -Name $ProxyService
    for ($i = 0; $i -lt 15; $i++) {
        if ((Get-Service $ServiceName).Status -eq 'Running' -and
            (Get-Service $ProxyService).Status -eq 'Running') { break }
        Start-Sleep -Seconds 1
    }
    if ((Get-Service $ServiceName).Status -ne 'Running') {
        Stop-Install "The Sphurana service did not start." `
            "Look at $LogDir\$ServiceName.err.log - the reason is almost always a bad value in $EnvFile."
    }

    # "Running" is not "ready". The service manager reports Running as soon as
    # the process starts, and the web server then has to generate its own
    # certificate authority and leaf certificate before it can complete a
    # single TLS handshake. On a fresh install that takes a few seconds, and
    # every HTTPS request fails until it finishes - which made verification
    # report failures on a completely healthy install.
    # Measured on a real install: the web server starts accepting connections
    # roughly 26ms BEFORE its certificate exists - it obtains one
    # asynchronously. A single request fired straight after "Running" lands
    # inside that window and fails the TLS handshake, which is exactly what
    # reported failures on a healthy install.
    Write-Host "  Waiting for the web server to be ready" -NoNewline
    $ready = $false
    for ($i = 0; $i -lt 90; $i++) {
        try {
            $null = Invoke-Site "/api/auth/me"
            $ready = $true
            break
        } catch { Write-Host "." -NoNewline; Start-Sleep -Milliseconds 500 }
    }
    Write-Host ""
    if ($ready) {
        Write-Ok "Sphurana is running and answering"
    } else {
        # Not fatal here: verification runs next and says precisely what is wrong.
        Write-Warn "The web server did not answer within 45s - the checks below will show what is wrong."
    }
}

# ---------------------------------------------------------------- verifying

function Test-Step {
    param([string]$Label, [scriptblock]$Test)
    try {
        if (& $Test) { Write-Ok $Label; return }
    } catch { }
    Write-Bad $Label
    $script:VerifyFailed++
}

function Invoke-Site {
    param([string]$Path, [string]$Method = "GET", $Body = $null)
    # Self-signed / internally-issued certificates are a normal outcome here,
    # so certificate validation is bypassed for these local checks only.
    Add-Type -TypeDefinition @"
using System.Net;
using System.Security.Cryptography.X509Certificates;
public class SphuranaCertBypass {
    public static void Enable() {
        ServicePointManager.ServerCertificateValidationCallback = delegate { return true; };
        ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
    }
}
"@ -ErrorAction SilentlyContinue
    [SphuranaCertBypass]::Enable()

    $params = @{
        Uri             = "https://$($Answer.Fqdn):$HttpsPort$Path"
        Method          = $Method
        UseBasicParsing = $true
        TimeoutSec      = 20
    }
    if ($Body) { $params.Body = $Body; $params.ContentType = "application/json" }
    return Invoke-WebRequest @params
}

function Invoke-Verify {
    Write-Step "Checking that everything actually works"

    Test-Step "Sphurana service is running"        { (Get-Service $ServiceName).Status -eq 'Running' }
    Test-Step "Service will start on boot"         { (Get-Service $ServiceName).StartType -eq 'Automatic' }
    Test-Step "Web server is running"              { (Get-Service $ProxyService).Status -eq 'Running' }
    Test-Step "Web page loads over HTTPS"          { (Invoke-Site "/").StatusCode -eq 200 }
    Test-Step "Backend answers through the proxy"  { (Invoke-Site "/api/auth/me").Content -match '"authenticated":false' }
    Test-Step "Sphurana_dev can sign in" {
        $body = @{ username = "Sphurana_dev"; password = $Answer.DevPassword } | ConvertTo-Json -Compress
        (Invoke-Site "/api/auth/login" "POST" $body).Content -match '"ok":true'
    }
    Test-Step "Access settings folder is writable" {
        $probe = Join-Path $StateDir ".write-probe"
        Set-Content -Path $probe -Value "x"; Remove-Item $probe -Force; $true
    }

    if (Get-Command pg_dump -ErrorAction SilentlyContinue) {
        Write-Ok "pg_dump available (Script Generator and Schema Diff will work)"
    } else {
        Write-Warn "pg_dump is missing - Script Generator and Schema Diff will fail. Everything else works."
    }

    if ($script:VerifyFailed -gt 0) {
        Write-Host ""
        Write-Host "  $($script:VerifyFailed) check(s) failed." -ForegroundColor Red -NoNewline
        Write-Host " Sphurana is installed but not fully working."
        Write-Host "  Send these files to the Sphurana team:"
        Write-Host ""
        Write-Host "      $LogDir\$ServiceName.err.log"
        Write-Host "      $LogFile"
        Write-Host ""
        exit 1
    }
}

function Show-Summary {
    Write-Host ""
    Write-Host ("=" * 70) -ForegroundColor Green
    Write-Host "  $AppName is installed and working." -ForegroundColor White
    Write-Host ("=" * 70) -ForegroundColor Green
    Write-Host ""
    Write-Host "  Address:   https://$($Answer.Fqdn):$HttpsPort/"
    Write-Host ""
    Write-Host "  Sign in with:"
    if ($script:DevPasswordIsDefault) {
        Write-Host "    Sphurana_dev   $DefaultDevPassword   (full access)"
    } else {
        Write-Host "    Sphurana_dev   (password kept from the previous install on this machine)"
    }
    if ($script:AppPasswordIsDefault) {
        Write-Host "    Sphurana_app   $DefaultAppPassword        (sees nothing until you grant screens)"
    } else {
        Write-Host "    Sphurana_app   (password kept from the previous install on this machine)"
    }
    Write-Host ""
    if ($script:DevPasswordIsDefault -or $script:AppPasswordIsDefault) {
        Write-Host "  These are the standard Sphurana passwords - the same at every site." -ForegroundColor Yellow
        Write-Host "  If this customer wants their own, edit $EnvFile"
        Write-Host "  and run: Restart-Service $ServiceName"
        Write-Host ""
    }

    if ($script:SelfSigned) {
        Write-Host "  Browser warning is expected." -ForegroundColor Yellow
        Write-Host "  The certificate is generated by the web server itself, so machines other"
        Write-Host "  than this one show a security warning on the first visit. Click Advanced,"
        Write-Host "  then continue. Ask the customer for a proper certificate to remove it."
        Write-Host ""
    }

    Write-Host "  Before you leave site:"
    Write-Host "    1. Open the address above and sign in as Sphurana_dev."
    Write-Host "    2. Open Access Control and tick the screens Sphurana_app should see."
    Write-Host "       (It sees nothing at all until you do this - that is deliberate.)"
    Write-Host "    3. Connect to the customer database once to confirm it is reachable."
    Write-Host "    4. Hand over both passwords to the customer."
    Write-Host ""
    Write-Host "  If the customer calls later:"
    Write-Host "    Restart:   Restart-Service $ServiceName"
    Write-Host "    Logs:      $LogDir"
    Write-Host "    Settings:  $EnvFile"
    Write-Host ""
    Write-Host "  One thing to warn them about: if someone is using the Query Log screen"
    Write-Host "  when the server is restarted, the customer database keeps logging every"
    Write-Host "  statement until someone resets it. Fix with:"
    Write-Host "      cd $InstallDir; npm run cleanup"
    Write-Host ""
    Write-Host "  Install log: $LogFile"
    Write-Host ""
}

# -------------------------------------------------------------- uninstall

function Invoke-Uninstall {
    Write-Step "Removing $AppName"
    if (-not (Confirm-Action "This removes Sphurana from this machine. Continue?")) {
        Write-Host "  Cancelled. Nothing was changed."
        exit 0
    }

    foreach ($pair in @(@{ Svc = $ServiceName; Exe = "sphurana-service.exe" },
                        @{ Svc = $ProxyService; Exe = "sphurana-proxy-service.exe" })) {
        if (Get-Service -Name $pair.Svc -ErrorAction SilentlyContinue) {
            $exe = Join-Path $InstallDir $pair.Exe
            if (Test-Path $exe) { & $exe stop 2>&1 | Out-Null; & $exe uninstall 2>&1 | Out-Null }
            else { & sc.exe delete $pair.Svc | Out-Null }
        }
    }
    Write-Ok "Services removed"

    foreach ($n in @("Sphurana HTTPS", "Sphurana HTTP", "Sphurana API (internal only)")) {  # "HTTP" kept for older installs
        Get-NetFirewallRule -DisplayName $n -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
    }
    Write-Ok "Firewall rules removed"

    if (Test-Path $InstallDir) { Remove-Item $InstallDir -Recurse -Force }
    Write-Ok "Application files removed"

    if (Confirm-Action "Also delete the saved access settings ($StateDir)?") {
        Remove-Item $StateDir -Recurse -Force -ErrorAction SilentlyContinue
        Write-Ok "Access settings removed"
    } else {
        Write-Host "  Kept $StateDir - a future reinstall will pick it up."
    }

    Write-Host ""
    Write-Host "  $AppName is no longer installed on this machine."
    Write-Host ""
}

# ------------------------------------------------------------------- main

function Main {
    $isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()
               ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not $isAdmin) {
        Stop-Install "This installer must be run as Administrator." `
            "Right-click PowerShell and choose 'Run as Administrator', then run it again."
    }

    Start-Transcript -Path $LogFile -Force | Out-Null
    try {
        Write-Host ""
        Write-Host "  $AppName installer" -ForegroundColor White
        Write-Host "  $(Get-Date)"

        Test-Connectivity

        if ($Uninstall) { Invoke-Uninstall; return }

        Import-Answers
        Import-ExistingEnv
        Invoke-Preflight

        if ($Check) {
            Write-Host ""
            Write-Host "  Check finished. Nothing on this machine was changed."
            Write-Host ""
            return
        }

        Get-Answers
        Install-NodeIfNeeded
        New-Folders
        Copy-Application
        Build-Application
        Write-EnvFile
        Install-AppService
        Install-Proxy
        Set-SystemPathForPgDump
        Set-FirewallRules
        Start-Services
        Invoke-Verify
        Show-Summary
    } finally {
        Stop-Transcript | Out-Null
    }
}

Main
