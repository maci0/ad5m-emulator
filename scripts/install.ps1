# Installs ad5m-emulator for this user, or a newer version over an older:
#
#   irm https://raw.githubusercontent.com/maci0/ad5m-emulator/main/scripts/install.ps1 | iex
#
# It is one file, %LOCALAPPDATA%\Programs\ad5m-emulator\ad5m-emulator.exe. An
# update keeps the version before as ad5m-emulator.previous.exe. No
# administrator. Printers are kept elsewhere, in %LOCALAPPDATA%\ad5m-emulator;
# this script does not touch them.
#
# The checksum finds a download that is broken. It does not help against
# somebody who controls the project's GitHub account: this script and the
# checksums come from there too.
#
# Windows PowerShell 5.1 and later. Only ASCII: 5.1 reads a file without a
# mark in the code page of the computer.
# SPDX-License-Identifier: GPL-2.0-or-later

# In a block of its own: nothing of it stays in the user's session, and a script
# that is cut off is no whole block and runs nothing.
& {
    $ErrorActionPreference = 'Stop'
    # The progress bar of 5.1 makes a download many times slower.
    $ProgressPreference = 'SilentlyContinue'
    $releases = 'https://github.com/maci0/ad5m-emulator/releases'
    $asset = 'ad5m-emulator-windows-x64.exe'

    # Not "exit": that would close the window of the user.
    function Stop-Install([string]$why) { throw "Not installed: $why" }
    function Get-File([string]$address, [string]$path, [string]$what) {
        for ($try = 1; ; $try++) {
            try { return Invoke-WebRequest -UseBasicParsing -Uri $address -OutFile $path }
            catch {
                if ($try -eq 3) { Stop-Install "$what did not come: $($_.Exception.Message) Start this again." }
                Start-Sleep -Seconds $try
            }
        }
    }
    function Get-Sum([string]$path) { (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant() }

    # A PowerShell of 32 bits names the processor in the second one.
    $processor = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    if ($processor -ne 'AMD64') { Stop-Install "there is a program for Windows on x86-64 only, and this is $processor. The printer runs in the browser too: https://maci0.github.io/ad5m-emulator/" }
    if (-not $env:LOCALAPPDATA) { Stop-Install 'LOCALAPPDATA is not set.' }
    # 5.1 on an older Windows 10 does not offer it by itself.
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    $bin = Join-Path $env:LOCALAPPDATA 'Programs\ad5m-emulator'
    $program = Join-Path $bin 'ad5m-emulator.exe'
    $previous = Join-Path $bin 'ad5m-emulator.previous.exe'
    $id = [guid]::NewGuid().ToString('N')
    $new = Join-Path $bin "ad5m-emulator.new-$id.exe"
    $sums = Join-Path $bin "sums-$id"
    try { New-Item -ItemType Directory -Force -Path $bin | Out-Null }
    catch { Stop-Install "$bin cannot be made: $($_.Exception.Message)" }

    try {
        # The address of the latest version leads to that of its number.
        try {
            $answer = [Net.WebRequest]::Create("$releases/latest").GetResponse()
            $page = $answer.ResponseUri.AbsoluteUri
            $answer.Close()
        } catch { Stop-Install "GitHub could not be reached: $($_.Exception.Message) Start this again later." }
        if ($page -notmatch '/tag/v(\d+\.\d+\.\d+)$') { Stop-Install 'GitHub names no version of ad5m-emulator.' }
        $version = $Matches[1]
        Get-File "$releases/download/v$version/SHA256SUMS" $sums 'the list of checksums'
        $sum = Get-Content -LiteralPath $sums | Where-Object { $_ -match "^([0-9a-f]{64}) [ *]$([regex]::Escape($asset))$" } | ForEach-Object { $Matches[1] } | Select-Object -First 1
        if (-not $sum) { Stop-Install "version $version has no program for this system. The printer runs in the browser too: https://maci0.github.io/ad5m-emulator/" }

        if ((Test-Path -LiteralPath $program) -and (Get-Sum $program) -eq $sum) {
            Write-Output "ad5m-emulator $version is installed already: $program"
        } else {
            Write-Output "Downloading ad5m-emulator $version"
            Get-File "$releases/download/v$version/$asset" $new 'the program'
            if ((Get-Sum $new) -ne $sum) { Stop-Install 'the file that came is not the one of the release. Start this again.' }
            $said = try { & $new --version } catch { $_.Exception.Message }
            if ("$said" -ne "ad5m-emulator $version") { Stop-Install "the program does not start on this computer: $said" }
            # Windows renames a program that runs, but neither overwrites nor deletes it.
            $old = $null
            if (Test-Path -LiteralPath $previous) {
                $old = Join-Path $bin "ad5m-emulator.old-$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()).exe"
                Move-Item -LiteralPath $previous -Destination $old
            }
            try {
                if (Test-Path -LiteralPath $program) { Move-Item -LiteralPath $program -Destination $previous }
                Move-Item -LiteralPath $new -Destination $program
            } catch {
                $why = $_.Exception.Message
                if (-not (Test-Path -LiteralPath $program) -and (Test-Path -LiteralPath $previous)) { Move-Item -LiteralPath $previous -Destination $program }
                if ($old -and -not (Test-Path -LiteralPath $previous)) { Move-Item -LiteralPath $old -Destination $previous }
                Stop-Install $why
            }
            # One that still runs stays until the next update.
            if ($old) { Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue }
            Write-Output "Installed ad5m-emulator $version`: $program"
        }
    } finally {
        Remove-Item -LiteralPath $new, $sums -Force -ErrorAction SilentlyContinue
    }

    if (($env:PATH -split ';') -contains $bin) { Write-Output 'Start it with: ad5m-emulator' }
    else { Write-Output "Start it with: & `"$program`"" }
}
