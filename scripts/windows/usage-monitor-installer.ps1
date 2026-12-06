# Antigravity Usage & Speed Monitor - Windows One-Click Installer & Updater
# Project: https://github.com/yuhuan-dev/antigravity-usage-monitor

$ErrorActionPreference = 'Continue'

try {
    [Console]::InputEncoding = [System.Text.Encoding]::UTF8
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}

$RepoUrl        = 'https://github.com/yuhuan-dev/antigravity-usage-monitor.git'
$RepoPageUrl    = 'https://github.com/yuhuan-dev/antigravity-usage-monitor'
$RawManifestUrl = 'https://raw.githubusercontent.com/yuhuan-dev/antigravity-usage-monitor/main/plugin.json'
$ReleaseZipUrl  = 'https://github.com/yuhuan-dev/antigravity-usage-monitor/releases/latest/download/usage-monitor.zip'

$PluginsRoot    = Join-Path (Join-Path (Join-Path $env:USERPROFILE '.gemini') 'config') 'plugins'
$InstallDir     = Join-Path $PluginsRoot 'usage-monitor'
$DataDir        = Join-Path (Join-Path (Join-Path (Join-Path $env:USERPROFILE '.gemini') 'antigravity') 'sidecar_data') 'usage-monitor'

# ---------------- Argument Parsing ----------------
$CliAction = ''
foreach ($arg in $args) {
    $norm = ([string]$arg).Trim().ToLowerInvariant().TrimStart('-')
    switch ($norm) {
        'install' { $CliAction = 'install' }
        'update'  { $CliAction = 'update' }
        'check'   { $CliAction = 'check' }
        'help'    { $CliAction = 'help' }
        'h'       { $CliAction = 'help' }
    }
}

# ---------------- Helpers ----------------
function Write-Banner([string]$Text) {
    Write-Host ''
    Write-Host '============================================================' -ForegroundColor DarkCyan
    Write-Host ("  " + $Text) -ForegroundColor Cyan
    Write-Host '============================================================' -ForegroundColor DarkCyan
}

function Write-Info([string]$Text) { Write-Host "[INFO] $Text" -ForegroundColor Gray }
function Write-Ok([string]$Text)   { Write-Host "[OK]   $Text" -ForegroundColor Green }
function Write-Warn([string]$Text) { Write-Host "[WARN] $Text" -ForegroundColor Yellow }
function Write-Err([string]$Text)  { Write-Host "[ERR]  $Text" -ForegroundColor Red }

function Find-GitExe {
    $cmd = Get-Command git -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) {
        return $cmd.Source
    }

    $candidates = New-Object System.Collections.Generic.List[string]
    foreach ($regPath in @('HKLM:\SOFTWARE\GitForWindows', 'HKCU:\SOFTWARE\GitForWindows', 'HKLM:\SOFTWARE\WOW6432Node\GitForWindows')) {
        try {
            $props = Get-ItemProperty -LiteralPath $regPath -ErrorAction SilentlyContinue
            if ($props -and $props.InstallPath) {
                $candidates.Add((Join-Path (Join-Path $props.InstallPath 'cmd') 'git.exe'))
            }
        } catch {}
    }
    if ($env:ProgramFiles) {
        $candidates.Add((Join-Path (Join-Path $env:ProgramFiles 'Git\cmd') 'git.exe'))
    }
    if (${env:ProgramFiles(x86)}) {
        $candidates.Add((Join-Path (Join-Path ${env:ProgramFiles(x86)} 'Git\cmd') 'git.exe'))
    }
    if ($env:LOCALAPPDATA) {
        $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\Git\cmd\git.exe'))
    }

    foreach ($p in $candidates) {
        if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) {
            return $p
        }
    }
    return $null
}

function Find-NodeExe {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) {
        return $cmd.Source
    }

    $candidates = New-Object System.Collections.Generic.List[string]
    foreach ($regPath in @('HKLM:\SOFTWARE\Node.js', 'HKCU:\SOFTWARE\Node.js')) {
        try {
            $props = Get-ItemProperty -LiteralPath $regPath -ErrorAction SilentlyContinue
            if ($props -and $props.InstallPath) {
                $candidates.Add((Join-Path $props.InstallPath 'node.exe'))
            }
        } catch {}
    }
    if ($env:ProgramFiles) {
        $candidates.Add((Join-Path (Join-Path $env:ProgramFiles 'nodejs') 'node.exe'))
    }
    if (${env:ProgramFiles(x86)}) {
        $candidates.Add((Join-Path (Join-Path ${env:ProgramFiles(x86)} 'nodejs') 'node.exe'))
    }
    if ($env:LOCALAPPDATA) {
        $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'))
    }
    if ($env:NVM_SYMLINK) {
        $candidates.Add((Join-Path $env:NVM_SYMLINK 'node.exe'))
    }

    foreach ($p in $candidates) {
        if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) {
            return $p
        }
    }
    return $null
}

function Get-NodeVersionText([string]$NodeExe) {
    if (-not $NodeExe) { return $null }
    try {
        $out = (& $NodeExe -v 2>$null)
        if ($LASTEXITCODE -eq 0 -and $out) {
            return ([string]$out).Trim()
        }
    } catch {}
    return $null
}

function Read-PluginManifest([string]$DirPath) {
    $manifestPath = Join-Path $DirPath 'plugin.json'
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        return $null
    }
    try {
        $raw = [System.IO.File]::ReadAllText($manifestPath, [System.Text.Encoding]::UTF8)
        return ($raw | ConvertFrom-Json)
    } catch {
        return $null
    }
}

function Parse-SemverParts([string]$Ver) {
    if (-not $Ver) { return $null }
    $clean = $Ver.Trim() -replace '^[vV]', ''
    $clean = ($clean -split '[-+]')[0]
    $parts = $clean -split '\.'
    if ($parts.Count -lt 2) { return $null }
    $nums = @()
    for ($i = 0; $i -lt 3; $i++) {
        $v = 0
        if ($i -lt $parts.Count) {
            if (-not [int]::TryParse($parts[$i], [ref]$v)) { return $null }
        }
        $nums += $v
    }
    return ,$nums
}

function Compare-Semver([string]$A, [string]$B) {
    $pa = Parse-SemverParts $A
    $pb = Parse-SemverParts $B
    if (-not $pa -or -not $pb) {
        if ($A -eq $B) { return 0 }
        return $null
    }
    for ($i = 0; $i -lt 3; $i++) {
        if ($pa[$i] -gt $pb[$i]) { return 1 }
        if ($pa[$i] -lt $pb[$i]) { return -1 }
    }
    return 0
}

function Invoke-CommandCapture([string]$ExePath, [string[]]$CmdArgs) {
    $output = & $ExePath @CmdArgs 2>&1
    $code = $LASTEXITCODE
    $text = ($output | ForEach-Object { [string]$_ }) -join "`n"
    return [pscustomobject]@{
        ExitCode = $code
        Output   = $text.Trim()
    }
}

function Get-LocalStatus([string]$GitExe) {
    $installed = Test-Path -LiteralPath $InstallDir -PathType Container
    $manifest = if ($installed) { Read-PluginManifest $InstallDir } else { $null }
    $hasCore = $installed -and (Test-Path -LiteralPath (Join-Path (Join-Path (Join-Path $InstallDir 'sidecars') 'panel') 'main.mjs') -PathType Leaf)
    $isGit = $installed -and (Test-Path -LiteralPath (Join-Path $InstallDir '.git'))

    $version = if ($manifest -and $manifest.version) { ([string]$manifest.version).Trim() } else { '' }
    $sha = ''
    $shortSha = ''
    $branch = ''
    $remoteUrl = ''
    $isDirty = $false

    if ($isGit -and $GitExe) {
        $rSha = Invoke-CommandCapture $GitExe @('-C', $InstallDir, 'rev-parse', 'HEAD')
        if ($rSha.ExitCode -eq 0) { $sha = $rSha.Output }
        $rShort = Invoke-CommandCapture $GitExe @('-C', $InstallDir, 'rev-parse', '--short', 'HEAD')
        if ($rShort.ExitCode -eq 0) { $shortSha = $rShort.Output }
        $rBranch = Invoke-CommandCapture $GitExe @('-C', $InstallDir, 'rev-parse', '--abbrev-ref', 'HEAD')
        if ($rBranch.ExitCode -eq 0) { $branch = $rBranch.Output }
        $rUrl = Invoke-CommandCapture $GitExe @('-C', $InstallDir, 'remote', 'get-url', 'origin')
        if ($rUrl.ExitCode -eq 0) { $remoteUrl = $rUrl.Output }
        $rStat = Invoke-CommandCapture $GitExe @('-C', $InstallDir, 'status', '--porcelain')
        if ($rStat.ExitCode -eq 0 -and $rStat.Output.Length -gt 0) { $isDirty = $true }
    }

    return [pscustomobject]@{
        Installed = ($installed -and ($null -ne $manifest))
        DirExists = $installed
        HasCore   = $hasCore
        IsGit     = $isGit
        Version   = $version
        Sha       = $sha
        ShortSha  = $shortSha
        Branch    = $branch
        RemoteUrl = $remoteUrl
        IsDirty   = $isDirty
    }
}

function Get-RemoteStatus([string]$GitExe) {
    $remoteVersion = ''
    $remoteSha = ''
    $remoteShortSha = ''
    $errors = @()

    try {
        $ts = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        $resp = Invoke-WebRequest -UseBasicParsing -Uri ($RawManifestUrl + "?t=$ts") -TimeoutSec 12 -Headers @{ 'Cache-Control' = 'no-cache' }
        $json = $resp.Content | ConvertFrom-Json
        if ($json -and $json.version) {
            $remoteVersion = ([string]$json.version).Trim()
        }
    } catch {
        $errors += ("Failed to fetch remote plugin.json: " + $_.Exception.Message)
    }

    if ($GitExe) {
        try {
            $rLs = Invoke-CommandCapture $GitExe @('ls-remote', $RepoUrl, 'refs/heads/main')
            if ($rLs.ExitCode -eq 0 -and $rLs.Output) {
                $firstLine = ($rLs.Output -split "`n")[0].Trim()
                if ($firstLine -match '^([0-9a-fA-F]{40})\s+') {
                    $remoteSha = $Matches[1].ToLowerInvariant()
                    $remoteShortSha = $remoteSha.Substring(0, 7)
                }
            } else {
                $errors += ("git ls-remote failed: " + $rLs.Output)
            }
        } catch {
            $errors += ("Failed to query remote commit: " + $_.Exception.Message)
        }
    }

    return [pscustomobject]@{
        Ok        = ($remoteVersion -ne '' -or $remoteSha -ne '')
        Version   = $remoteVersion
        Sha       = $remoteSha
        ShortSha  = $remoteShortSha
        ErrorText = ($errors -join '; ')
    }
}

function Get-UpdateVerdict($Local, $Remote) {
    if (-not $Local.Installed) {
        return 'NOT_INSTALLED'
    }
    if (-not $Remote.Ok) {
        return 'CHECK_FAILED'
    }
    if ($Remote.Version -and $Local.Version) {
        $cmp = Compare-Semver $Remote.Version $Local.Version
        if ($null -ne $cmp -and $cmp -gt 0) {
            return 'UPDATE_VERSION'
        }
        if ($null -ne $cmp -and $cmp -lt 0) {
            return 'LOCAL_AHEAD'
        }
    }
    if ($Local.IsGit -and $Remote.Sha -and $Local.Sha) {
        if ($Local.Sha.ToLowerInvariant() -ne $Remote.Sha.ToLowerInvariant()) {
            return 'UPDATE_COMMIT'
        }
        return 'UP_TO_DATE'
    }
    if (-not $Local.IsGit) {
        return 'NON_GIT_UP_TO_DATE'
    }
    return 'UP_TO_DATE'
}

function Verify-InstalledPlugin([string]$NodeExe) {
    $required = @(
        (Join-Path $InstallDir 'plugin.json'),
        (Join-Path $InstallDir 'mcp_config.json'),
        (Join-Path (Join-Path (Join-Path $InstallDir 'sidecars') 'panel') 'main.mjs'),
        (Join-Path (Join-Path (Join-Path $InstallDir 'sidecars') 'panel') 'mcp-entry.mjs'),
        (Join-Path (Join-Path (Join-Path $InstallDir 'sidecars') 'panel') 'app.js')
    )
    foreach ($f in $required) {
        if (-not (Test-Path -LiteralPath $f -PathType Leaf)) {
            Write-Err "Verification failed, missing required file: $f"
            return $false
        }
    }
    if ($NodeExe) {
        foreach ($js in @('main.mjs', 'mcp-entry.mjs')) {
            $p = Join-Path (Join-Path (Join-Path $InstallDir 'sidecars') 'panel') $js
            $res = Invoke-CommandCapture $NodeExe @('--check', $p)
            if ($res.ExitCode -ne 0) {
                Write-Err "Syntax check failed for ${js}: $($res.Output)"
                return $false
            }
        }
    }
    return $true
}

function Install-ViaZip([string]$TargetDir) {
    $tempRoot = Join-Path $env:TEMP ("usage-monitor-zip-" + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
    $zipPath  = Join-Path $tempRoot 'usage-monitor.zip'
    $extDir   = Join-Path $tempRoot 'extracted'
    New-Item -ItemType Directory -Path $extDir -Force | Out-Null
    try {
        Write-Info "Downloading release archive: $ReleaseZipUrl"
        Invoke-WebRequest -UseBasicParsing -Uri $ReleaseZipUrl -OutFile $zipPath -TimeoutSec 60
        Write-Info 'Extracting archive...'
        Expand-Archive -LiteralPath $zipPath -DestinationPath $extDir -Force

        $srcRoot = $null
        if (Test-Path -LiteralPath (Join-Path $extDir 'plugin.json') -PathType Leaf) {
            $srcRoot = $extDir
        } else {
            foreach ($d in (Get-ChildItem -LiteralPath $extDir -Directory)) {
                if (Test-Path -LiteralPath (Join-Path $d.FullName 'plugin.json') -PathType Leaf) {
                    $srcRoot = $d.FullName
                    break
                }
            }
        }
        if (-not $srcRoot) {
            throw 'plugin.json not found in extracted archive'
        }

        if (Test-Path -LiteralPath $TargetDir) {
            Remove-Item -LiteralPath $TargetDir -Recurse -Force
        }
        New-Item -ItemType Directory -Path (Split-Path -Parent $TargetDir) -Force | Out-Null
        Copy-Item -LiteralPath $srcRoot -Destination $TargetDir -Recurse -Force
        return $true
    } finally {
        if (Test-Path -LiteralPath $tempRoot) {
            Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Show-PostInstallTips {
    Write-Host ''
    Write-Host '------------------------------------------------------------' -ForegroundColor DarkGray
    Write-Host '  Next Steps:' -ForegroundColor White
    Write-Host '  1. Open Customizations -> Installed in Antigravity and enable usage-monitor.' -ForegroundColor Gray
    Write-Host '     (After updating an already-enabled plugin, toggle it off and back on.)' -ForegroundColor Gray
    Write-Host '  2. Restart Antigravity IDE / VS Code once after first activation to mount the capsule.' -ForegroundColor Gray
    Write-Host "  3. User settings and history are stored separately in: $DataDir" -ForegroundColor Gray
    Write-Host '     (Reinstalling or updating the plugin folder preserves your history.)' -ForegroundColor DarkGray
    Write-Host '------------------------------------------------------------' -ForegroundColor DarkGray
}

function Invoke-InstallAction([string]$GitExe, [string]$NodeExe, [bool]$NonInteractive) {
    Write-Host ''
    $local = Get-LocalStatus $GitExe
    if ($local.DirExists) {
        if ($local.IsGit -and $local.Installed) {
            Write-Warn "Existing Git installation detected (v$($local.Version))."
            if (-not $NonInteractive) {
                $ans = Read-Host 'Reinstall cleanly (delete directory and re-clone)? [y/N]'
                if ($ans -notin @('y', 'Y', 'yes', 'YES')) {
                    Write-Info 'Reinstall cancelled. Use option [2] to update.'
                    return $true
                }
            } else {
                Write-Info 'Non-interactive mode: performing clean reinstall...'
            }
        } else {
            Write-Warn "Target directory already exists (non-Git or incomplete): $InstallDir"
            if (-not $NonInteractive) {
                $ans = Read-Host 'Replace with official Git clone (recommended for incremental updates)? [Y/n]'
                if ($ans -in @('n', 'N', 'no', 'NO')) {
                    Write-Info 'Install cancelled.'
                    return $false
                }
            }
        }
    }

    if (-not (Test-Path -LiteralPath $PluginsRoot)) {
        New-Item -ItemType Directory -Path $PluginsRoot -Force | Out-Null
    }

    $stagingDir = Join-Path $PluginsRoot ('.usage-monitor-staging-' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
    $backupDir  = Join-Path $PluginsRoot ('.usage-monitor-backup-' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())

    $clonedOk = $false
    if ($GitExe) {
        Write-Info 'Cloning repository into staging directory...'
        Write-Info "Repository: $RepoUrl"
        & $GitExe clone --filter=blob:none --single-branch $RepoUrl $stagingDir
        if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath (Join-Path $stagingDir 'plugin.json'))) {
            $clonedOk = $true
        } else {
            Write-Warn 'Git clone failed. Cleaning up staging directory...'
            if (Test-Path -LiteralPath $stagingDir) {
                Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
            }
            $doZip = $NonInteractive
            if (-not $NonInteractive) {
                $ans = Read-Host 'Fallback to Release ZIP archive installation? [Y/n]'
                $doZip = ($ans -notin @('n', 'N', 'no', 'NO'))
            }
            if ($doZip) {
                try {
                    $clonedOk = Install-ViaZip $stagingDir
                } catch {
                    Write-Err ("ZIP installation failed: " + $_.Exception.Message)
                    return $false
                }
            } else {
                return $false
            }
        }
    } else {
        Write-Warn 'Git not found. Falling back to Release ZIP installation.'
        try {
            $clonedOk = Install-ViaZip $stagingDir
        } catch {
            Write-Err ("ZIP installation failed: " + $_.Exception.Message)
            return $false
        }
    }

    if (-not $clonedOk) {
        Write-Err 'Installation did not complete.'
        return $false
    }

    try {
        if (Test-Path -LiteralPath $InstallDir) {
            Move-Item -LiteralPath $InstallDir -Destination $backupDir -Force
        }
        Move-Item -LiteralPath $stagingDir -Destination $InstallDir -Force
        if (Test-Path -LiteralPath $backupDir) {
            Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    } catch {
        Write-Err ("Failed to swap plugin directory: " + $_.Exception.Message)
        Write-Warn 'If the plugin is currently running, disable it in Antigravity or close the client and retry.'
        if (-not (Test-Path -LiteralPath $InstallDir) -and (Test-Path -LiteralPath $backupDir)) {
            Move-Item -LiteralPath $backupDir -Destination $InstallDir -Force -ErrorAction SilentlyContinue
        }
        return $false
    }

    if (Verify-InstalledPlugin $NodeExe) {
        $newLocal = Get-LocalStatus $GitExe
        $shaText = if ($newLocal.ShortSha) { " ($($newLocal.ShortSha))" } else { '' }
        Write-Ok "Installed successfully! Version: v$($newLocal.Version)$shaText"
        Show-PostInstallTips
        return $true
    }
    return $false
}

function Invoke-UpdateAction([string]$GitExe, [string]$NodeExe, [bool]$NonInteractive) {
    Write-Host ''
    $local = Get-LocalStatus $GitExe
    if (-not $local.Installed) {
        Write-Warn 'usage-monitor is not installed yet.'
        if ($NonInteractive) {
            return Invoke-InstallAction $GitExe $NodeExe $true
        }
        $ans = Read-Host 'Install it now? [Y/n]'
        if ($ans -notin @('n', 'N', 'no', 'NO')) {
            return Invoke-InstallAction $GitExe $NodeExe $false
        }
        return $false
    }

    if (-not $local.IsGit -or -not $GitExe) {
        if (-not $local.IsGit) {
            Write-Warn 'Current installation is not a Git repository (likely installed from ZIP).'
        } else {
            Write-Warn 'Git not found; cannot run incremental git pull.'
        }
        if ($NonInteractive) {
            return Invoke-InstallAction $GitExe $NodeExe $true
        }
        $ans = Read-Host 'Migrate/upgrade to the latest version now (history is preserved)? [Y/n]'
        if ($ans -notin @('n', 'N', 'no', 'NO')) {
            return Invoke-InstallAction $GitExe $NodeExe $true
        }
        return $false
    }

    if ($local.RemoteUrl -and ($local.RemoteUrl -ne $RepoUrl) -and ($local.RemoteUrl -match 'antigravity-usage-monitor')) {
        Write-Info "Updating origin remote URL to: $RepoUrl"
        & $GitExe -C $InstallDir remote set-url origin $RepoUrl
    }

    if ($local.Branch -and $local.Branch -ne 'main') {
        Write-Warn "Current branch is [$($local.Branch)]. Switching to main before updating..."
        & $GitExe -C $InstallDir checkout main
        if ($LASTEXITCODE -ne 0) {
            Write-Err 'Failed to checkout main branch.'
            return $false
        }
    }

    if ($local.IsDirty) {
        Write-Warn 'Uncommitted changes or untracked files detected in plugin directory.'
        $doReset = $false
        if (-not $NonInteractive) {
            $ans = Read-Host 'Discard local plugin directory changes and sync to upstream (history is unaffected)? [y/N]'
            $doReset = ($ans -in @('y', 'Y', 'yes', 'YES'))
        }
        if (-not $doReset) {
            Write-Info 'Update skipped to preserve local changes.'
            return $false
        }
        & $GitExe -C $InstallDir reset --hard HEAD
        & $GitExe -C $InstallDir clean -fd
    }

    $oldVer = $local.Version
    $oldSha = $local.ShortSha

    Write-Info 'Fetching and pulling latest changes (git pull --ff-only)...'
    & $GitExe -C $InstallDir fetch origin main --tags
    if ($LASTEXITCODE -ne 0) {
        Write-Err 'Failed to fetch from GitHub. Check your network or proxy settings.'
        return $false
    }

    & $GitExe -C $InstallDir pull --ff-only origin main
    if ($LASTEXITCODE -ne 0) {
        Write-Warn 'Fast-forward pull failed (local branch may have diverged).'
        if (-not $NonInteractive) {
            $ans = Read-Host 'Reset hard to origin/main? [y/N]'
            if ($ans -in @('y', 'Y', 'yes', 'YES')) {
                & $GitExe -C $InstallDir reset --hard origin/main
                if ($LASTEXITCODE -ne 0) {
                    Write-Err 'git reset --hard origin/main failed.'
                    return $false
                }
            } else {
                return $false
            }
        } else {
            return $false
        }
    }

    if (-not (Verify-InstalledPlugin $NodeExe)) {
        return $false
    }

    $after = Get-LocalStatus $GitExe
    if ($oldSha -eq $after.ShortSha -and $oldVer -eq $after.Version) {
        Write-Ok "Already up to date: v$($after.Version) ($($after.ShortSha))"
    } else {
        Write-Ok "Updated: v$oldVer ($oldSha) -> v$($after.Version) ($($after.ShortSha))"
        Show-PostInstallTips
    }
    return $true
}

function Show-Dashboard($GitExe, $NodeExe, $Local, $Remote, $Verdict) {
    try { Clear-Host } catch {}
    Write-Banner 'Antigravity Usage & Speed Monitor - Installer / Updater'
    Write-Host "  Repository  : $RepoPageUrl" -ForegroundColor DarkGray
    Write-Host "  Install Dir : $InstallDir" -ForegroundColor DarkGray

    $gitText  = if ($GitExe) { $GitExe } else { 'Not found (ZIP fallback will be used)' }
    $nodeVer  = Get-NodeVersionText $NodeExe
    $nodeText = if ($nodeVer) { "$nodeVer ($NodeExe)" } else { 'Not found (Node.js 22.5+ recommended)' }
    Write-Host "  Git Binary  : $gitText" -ForegroundColor DarkGray
    Write-Host "  Node Binary : $nodeText" -ForegroundColor DarkGray
    Write-Host ''

    Write-Host '  [Local Status]' -ForegroundColor White
    if ($Local.Installed) {
        $modeText = if ($Local.IsGit) { "Git ($($Local.Branch) @ $($Local.ShortSha))" } else { 'Non-Git directory (ZIP)' }
        Write-Host "    Version     : v$($Local.Version)" -ForegroundColor Green
        Write-Host "    Install Mode: $modeText" -ForegroundColor Gray
        if ($Local.IsDirty) {
            Write-Host '    Worktree    : Dirty (uncommitted changes present)' -ForegroundColor Yellow
        }
    } else {
        Write-Host '    Status      : Not installed' -ForegroundColor Yellow
    }

    Write-Host ''
    Write-Host '  [Remote Check (GitHub main)]' -ForegroundColor White
    if ($Remote.Ok) {
        $rVerText = if ($Remote.Version) { "v$($Remote.Version)" } else { 'unknown' }
        $rShaText = if ($Remote.ShortSha) { $Remote.ShortSha } else { 'unknown' }
        Write-Host "    Latest      : $rVerText ($rShaText)" -ForegroundColor Cyan
    } else {
        Write-Host "    Check Failed: $($Remote.ErrorText)" -ForegroundColor Red
    }

    Write-Host ''
    Write-Host '  [Summary]' -ForegroundColor White
    switch ($Verdict) {
        'NOT_INSTALLED' {
            Write-Host '    >> Not installed yet. Choose [1] to install.' -ForegroundColor Yellow
        }
        'UPDATE_VERSION' {
            Write-Host "    >> Update available: v$($Local.Version) -> v$($Remote.Version). Choose [2] to update." -ForegroundColor Green
        }
        'UPDATE_COMMIT' {
            Write-Host "    >> New commits available on main: v$($Local.Version) ($($Local.ShortSha) -> $($Remote.ShortSha)). Choose [2] to update." -ForegroundColor Green
        }
        'UP_TO_DATE' {
            Write-Host "    >> Already up to date (v$($Local.Version) / $($Local.ShortSha))." -ForegroundColor Green
        }
        'NON_GIT_UP_TO_DATE' {
            Write-Host "    >> Version matches remote (v$($Local.Version)), non-Git install. Use [1] to switch to Git." -ForegroundColor Yellow
        }
        'LOCAL_AHEAD' {
            Write-Host "    >> Local version (v$($Local.Version)) is newer than remote main (v$($Remote.Version))." -ForegroundColor Cyan
        }
        'CHECK_FAILED' {
            Write-Host '    >> Remote check failed (network/timeout). Press [3] to retry or proceed manually.' -ForegroundColor Yellow
        }
    }
    Write-Host ''
}

# ---------------- Main ----------------
$GitExe  = Find-GitExe
$NodeExe = Find-NodeExe

if ($CliAction -eq 'help') {
    Write-Host 'Usage: usage-monitor-installer.bat [--check | --install | --update]'
    exit 0
}

if ($CliAction -eq 'check') {
    $local   = Get-LocalStatus $GitExe
    $remote  = Get-RemoteStatus $GitExe
    $verdict = Get-UpdateVerdict $local $remote
    Write-Host "LOCAL_INSTALLED=$($local.Installed); LOCAL_VERSION=$($local.Version); LOCAL_SHA=$($local.ShortSha); IS_GIT=$($local.IsGit)"
    Write-Host "REMOTE_OK=$($remote.Ok); REMOTE_VERSION=$($remote.Version); REMOTE_SHA=$($remote.ShortSha)"
    Write-Host "VERDICT=$verdict"
    if (-not $remote.Ok) { exit 2 }
    exit 0
}

if ($CliAction -eq 'install') {
    $ok = Invoke-InstallAction $GitExe $NodeExe $true
    if ($ok) { exit 0 } else { exit 1 }
}

if ($CliAction -eq 'update') {
    $ok = Invoke-UpdateAction $GitExe $NodeExe $true
    if ($ok) { exit 0 } else { exit 1 }
}

# Interactive mode: check updates automatically on startup
Write-Host ''
Write-Info 'Checking local installation and GitHub updates...'
$local   = Get-LocalStatus $GitExe
$remote  = Get-RemoteStatus $GitExe
$verdict = Get-UpdateVerdict $local $remote

while ($true) {
    Show-Dashboard $GitExe $NodeExe $local $remote $verdict

    $defaultOpt = '0'
    if ($verdict -eq 'NOT_INSTALLED') {
        $defaultOpt = '1'
    } elseif ($verdict -in @('UPDATE_VERSION', 'UPDATE_COMMIT')) {
        $defaultOpt = '2'
    }

    $installLabel = if ($local.Installed) { 'Reinstall / Switch to Git' } else { 'Install (Recommended)' }
    Write-Host '  Actions:' -ForegroundColor Cyan
    Write-Host "    [1] $installLabel"
    Write-Host '    [2] Update to Latest'
    Write-Host '    [3] Re-check for Updates'
    Write-Host '    [4] Open Plugin Install Folder'
    Write-Host '    [5] Open Plugin Data Folder'
    Write-Host '    [0] Exit'
    Write-Host ''

    $choice = Read-Host "  Select option (press Enter for [$defaultOpt])"
    if ([string]::IsNullOrWhiteSpace($choice)) {
        $choice = $defaultOpt
    } else {
        $choice = $choice.Trim()
    }

    switch ($choice) {
        '1' {
            [void](Invoke-InstallAction $GitExe $NodeExe $false)
            Write-Host ''
            Read-Host 'Press Enter to return to menu' | Out-Null
            $local   = Get-LocalStatus $GitExe
            $remote  = Get-RemoteStatus $GitExe
            $verdict = Get-UpdateVerdict $local $remote
        }
        '2' {
            [void](Invoke-UpdateAction $GitExe $NodeExe $false)
            Write-Host ''
            Read-Host 'Press Enter to return to menu' | Out-Null
            $local   = Get-LocalStatus $GitExe
            $remote  = Get-RemoteStatus $GitExe
            $verdict = Get-UpdateVerdict $local $remote
        }
        '3' {
            Write-Host ''
            Write-Info 'Re-checking remote updates...'
            $local   = Get-LocalStatus $GitExe
            $remote  = Get-RemoteStatus $GitExe
            $verdict = Get-UpdateVerdict $local $remote
        }
        '4' {
            $openPath = if (Test-Path -LiteralPath $InstallDir) { $InstallDir } elseif (Test-Path -LiteralPath $PluginsRoot) { $PluginsRoot } else { $env:USERPROFILE }
            Start-Process explorer.exe -ArgumentList "`"$openPath`""
        }
        '5' {
            if (Test-Path -LiteralPath $DataDir) {
                Start-Process explorer.exe -ArgumentList "`"$DataDir`""
            } else {
                Write-Warn "Data folder has not been created yet (created on first run): $DataDir"
                Start-Sleep -Seconds 2
            }
        }
        '0' {
            exit 0
        }
        default {
            Write-Warn "Invalid selection: $choice"
            Start-Sleep -Seconds 1
        }
    }
}
