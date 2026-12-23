# Windows PowerShell 5.1. NSIS runs this *after* scope and registry checks.
# Exit codes are interpreted by scripts/nsis/installUtil.nsh. Do not print secrets.
param(
    [Parameter(Mandatory)][string]$Target,
    [Parameter(Mandatory)][string]$Roaming,
    [Parameter(Mandatory)][ValidateSet('New', 'Upgrade')][string]$Mode,
    [Parameter(Mandatory)][int]$SizeKB,
    [switch]$Silent
)
$ErrorActionPreference = 'Stop'
$exe = 'Mercari Pulse.exe'
$uninstaller = 'Uninstall Mercari Pulse.exe'
$archive = 'resources\app.asar'
$payload = Join-Path $PSScriptRoot 'payload'
# Electron can use either productName or package.name. The packaged
# package.json can omit productName even when the exe has that name.
$profiles = @((Join-Path $Roaming 'Mercari Pulse'), (Join-Path $Roaming 'mercari-pulse'))
$backupRoot = Join-Path $Roaming 'Mercari Pulse Backups'
$id = [guid]::NewGuid().ToString('N')
$files = [IO.File]
$dirs = [IO.Directory]

function Assert-PlainPath([string]$Path) {
    # Neither the new payload nor a backup may be redirected by a junction.
    while ($Path) {
        try {
            if ($files::GetAttributes($Path) -band [IO.FileAttributes]::ReparsePoint) { throw 'Link' }
        } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {}
        $Path = [IO.Path]::GetDirectoryName($Path)
    }
}

function Get-Digest($Path) {
    $sha = [Security.Cryptography.SHA256]::Create()
    $stream = $files::OpenRead($Path)
    try { [Convert]::ToBase64String($sha.ComputeHash($stream)) }
    finally { $stream.Dispose(); $sha.Dispose() }
}

function Assert-MatchingCopy($From, $To) {
    if ((Get-Digest $From) -cne (Get-Digest $To)) { throw 'Copy mismatch' }
}

function Backup-Profile([string]$profileDir) {
    Assert-PlainPath $profileDir
    if (!$dirs::Exists($profileDir)) { return }
    # Includes 0.4.x state, recovery copies, DPAPI ciphertext and Electron's
    # Local State. Omit browser caches, sessions and transient lock files.
    $sources = @($dirs::GetFiles($profileDir) | Where-Object {
        [IO.Path]::GetFileName($_) -match '^(state\.json(\..*)?|(qqbot-secret|bark-device-keys|google-session)\.dat|jpy-cny\.json)$'
    })
    $keywords = Join-Path $profileDir 'keyword-backups'
    Assert-PlainPath $keywords
    if ($dirs::Exists($keywords)) { $sources += $dirs::GetFiles($keywords, '*.json') }
    if (!$sources.Count) { return }
    $localState = Join-Path $profileDir 'Local State'
    if ($files::Exists($localState)) { $sources += $localState }

    Assert-PlainPath $backupRoot
    $snapshot = Join-Path $backupRoot ((Get-Date -Format 'yyyyMMdd-HHmmss-') + $id + '-' + [IO.Path]::GetFileName($profileDir))
    $partial = "$snapshot.partial"
    foreach ($source in $sources) {
        Assert-PlainPath $source
        $copy = Join-Path $partial $source.Substring($profileDir.Length + 1)
        [void]$dirs::CreateDirectory([IO.Path]::GetDirectoryName($copy))
        $files::Copy($source, $copy, $false)
        Assert-MatchingCopy $source $copy
    }
    $dirs::Move($partial, $snapshot)
}

function Wait-ForRelease([string]$Path, [int]$Timeout, [int]$Code, [switch]$Hold) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            # Opening (without truncation) for exclusive write fails while
            # Windows has the executable mapped, including renderer processes.
            # Keep the main image unavailable for relaunch during backup and
            # staging. Share delete so the old image can still be renamed.
            if ($Hold) { return $files::Open($Path, 'Open', 'Write', 'Delete') }
            $handle = $files::Open($Path, 'Open', 'Write', 'None')
            $handle.Dispose()
            return
        } catch [IO.IOException] {
            if ($watch.Elapsed.TotalSeconds -ge $Timeout) { exit $Code }
            Start-Sleep -Milliseconds 250
        }
    } while ($true)
}

function Request-Exit([string]$profileDir) {
    # Only newer versions publish a per-launch token in this user's profile.
    # Never start an executable from the old directory or kill a process.
    $ready = Join-Path $profileDir 'installer-ready.json'
    if ($Silent -or !$files::Exists($ready)) { return }
    Assert-PlainPath $ready
    $instance = $files::ReadAllText($ready) | ConvertFrom-Json
    if ($instance.exe -isnot [string] -or !$program.Equals($instance.exe, 'OrdinalIgnoreCase') -or
        $instance.token -isnot [string] -or $instance.token -cnotmatch '^[a-f0-9]{32}$') { return }
    $request = Join-Path $profileDir ("installer-" + $instance.token + '.quit')
    $files::Open($request, 'CreateNew', 'Write', 'None').Dispose()
}

$code = 20
try {
    $Target = [IO.Path]::GetFullPath($Target).TrimEnd('\')
    if ($Target -notmatch '^[A-Za-z]:\\' -or $Target -match '[: ]$') { exit 20 }
    Assert-PlainPath $Target
    foreach ($protected in ($profiles + @($backupRoot, $PSScriptRoot))) {
        if (("$Target\").StartsWith("$protected\", 'OrdinalIgnoreCase') -or
            ("$protected\").StartsWith("$Target\", 'OrdinalIgnoreCase')) { exit 20 }
    }
    $program = Join-Path $Target $exe
    if ($Mode -eq 'New') {
        if ($dirs::Exists($Target) -and $dirs::GetFileSystemEntries($Target).Count) { exit 20 }
    } else {
        foreach ($name in @($exe, $archive, $uninstaller)) {
            $old = Join-Path $Target $name
            Assert-PlainPath $old
            if (!$files::Exists($old)) { exit 20 }
        }
    }

    $code = 24
    $hashes = [hashtable]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($line in $files::ReadAllLines((Join-Path $PSScriptRoot 'payload.sha256'))) {
        $hashes.Add($line.Substring(45), $line.Substring(0, 44))
    }
    $package = @($dirs::GetFiles($payload, '*', 'AllDirectories') | ForEach-Object {
        $_.Substring($payload.Length + 1)
    })
    foreach ($name in @($exe, $archive, $uninstaller)) {
        if ($name -notin $package -or !([IO.FileInfo]::new((Join-Path $payload $name)).Length)) { exit 24 }
    }
    if ($package.Count -ne $hashes.Count) { exit 24 }
    $bytes = 0L
    foreach ($name in $package) {
        if ((Get-Digest (Join-Path $payload $name)) -cne $hashes[$name]) { exit 24 }
        if ($name -ne $uninstaller) { $bytes += [IO.FileInfo]::new((Join-Path $payload $name)).Length }
    }
    if (!$bytes -or [math]::Ceiling($bytes / 1KB) -ne $SizeKB) { exit 24 }

    if ($Mode -eq 'Upgrade') {
        # Compare the installed PE product to the verified embedded image;
        # the filename and an uninstall value alone do not prove identity.
        $code = 20
        $product = [Diagnostics.FileVersionInfo]::GetVersionInfo((Join-Path $payload $exe)).ProductName
        if (!$product -or [Diagnostics.FileVersionInfo]::GetVersionInfo($program).ProductName -ne $product) { exit 20 }
        $code = 22
        $wait = 30
        foreach ($profileDir in $profiles) {
            try { Request-Exit $profileDir } catch { } # Missing/busy handshake: use the tray.
        }
        $guard = Wait-ForRelease $program $wait 21 -Hold
    }
    $code = 22
    $plan = foreach ($name in $package) {
        $path = Join-Path $Target $name
        Assert-PlainPath $path
        if ($dirs::Exists($path)) { exit 20 }
        if ($path -ne $program -and $files::Exists($path)) { Wait-ForRelease $path 5 22 }
        [pscustomobject]@{
            Source = Join-Path $payload $name
            Path = $path
            Old = "$path.previous-$id"
            New = "$path.new-$id"
            Saved = $false
            Installed = $false
        }
    }

    $code = 23
    foreach ($profileDir in $profiles) { Backup-Profile $profileDir }

    # Stage on the target volume. Move the old exe out first and publish
    # the new exe last. Touch only exact payload files, never remove a tree.
    $code = 25
    $ordered = @($plan | Sort-Object { $_.Path -ne $program })
    $created = [Collections.Generic.HashSet[string]]::new()
    try {
        foreach ($item in $ordered) {
            $parent = [IO.Path]::GetDirectoryName($item.Path)
            for ($p = $parent; $p -ne $Target -and !$dirs::Exists($p); $p = [IO.Path]::GetDirectoryName($p)) {
                [void]$created.Add($p)
            }
            [void]$dirs::CreateDirectory($parent)
            $files::Copy($item.Source, $item.New, $false)
            $name = $item.Source.Substring($payload.Length + 1)
            if ((Get-Digest $item.New) -cne $hashes[$name]) { throw 'Staging mismatch' }
        }
        foreach ($item in $ordered) {
            if ($files::Exists($item.Path)) {
                if ($Mode -eq 'New') { throw 'Target no longer empty' }
                $files::Move($item.Path, $item.Old)
                $item.Saved = $true
            }
        }
        [array]::Reverse($ordered)
        foreach ($item in $ordered) {
            $files::Move($item.New, $item.Path)
            $item.Installed = $true
        }
    } catch {
        foreach ($item in ($plan | Sort-Object { $_.Path -eq $program })) {
            try {
                if ($item.Installed) { $files::Delete($item.Path) }
                if ($item.Saved) { $files::Move($item.Old, $item.Path) }
                if ($files::Exists($item.New)) { $files::Delete($item.New) }
            } catch { $code = 26 }
        }
        # A failed first install should still have an empty target on retry.
        foreach ($folder in ($created | Sort-Object Length -Descending)) {
            try { $dirs::Delete($folder, $false) } catch {}
        }
        exit $code
    }
    foreach ($item in $plan) {
        if ($item.Saved) { try { $files::Delete($item.Old) } catch {} }
    }
    exit 0
} catch {
    exit $code
} finally {
    if ($guard) { $guard.Dispose() }
}
