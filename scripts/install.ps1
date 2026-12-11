[CmdletBinding()]
param(
    [string]$Version = "latest",
    [string]$Repo = "JoJoJotarou/agy-fairshare",
    [string]$InstallDir = "$env:LOCALAPPDATA\agy-fairshare\bin",
    [switch]$FromSource
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

# Ensure TLS 1.2+ on Windows PowerShell 5.1.
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
    # Ignore if platform handles TLS defaults natively (PowerShell 7+ on non-Windows/modern .NET).
}

function Get-CollectorArch {
    $rawArch = $env:PROCESSOR_ARCHITEW6432
    if ([string]::IsNullOrWhiteSpace($rawArch)) {
        $rawArch = $env:PROCESSOR_ARCHITECTURE
    }
    if ([string]::IsNullOrWhiteSpace($rawArch)) {
        try {
            $rawArch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
        } catch {
            $rawArch = ""
        }
    }

    switch ($rawArch.Trim().ToUpperInvariant()) {
        "AMD64" { return "amd64" }
        "X64"   { return "amd64" }
        "ARM64" { return "arm64" }
        default { throw "Unsupported Windows architecture: '$rawArch' (supported: AMD64/X64, ARM64)" }
    }
}

function Resolve-CollectorDir {
    $cwdCandidate = Join-Path (Get-Location).Path "collector"
    if (Test-Path (Join-Path $cwdCandidate "go.mod")) {
        return $cwdCandidate
    }
    if (-not [string]::IsNullOrWhiteSpace($PSScriptRoot)) {
        $scriptParent = Split-Path -Parent $PSScriptRoot
        $relCandidate = Join-Path $scriptParent "collector"
        if (Test-Path (Join-Path $relCandidate "go.mod")) {
            return $relCandidate
        }
    }
    throw "Could not locate .\collector\go.mod from the current directory or script parent."
}

function Resolve-LatestReleaseTag {
    param([string]$RepoSlug)

    $latestUrl = "https://github.com/$RepoSlug/releases/latest"
    try {
        $resp = Invoke-WebRequest -UseBasicParsing -Uri $latestUrl
        $effectiveUri = $null
        if ($resp.BaseResponse -and $resp.BaseResponse.ResponseUri) {
            $effectiveUri = $resp.BaseResponse.ResponseUri.AbsoluteUri
        } elseif ($resp.BaseResponse -and $resp.BaseResponse.RequestMessage -and $resp.BaseResponse.RequestMessage.RequestUri) {
            $effectiveUri = $resp.BaseResponse.RequestMessage.RequestUri.AbsoluteUri
        }
        if ($effectiveUri -and $effectiveUri -match '/releases/tag/([^/?#]+)') {
            return $Matches[1]
        }
    } catch {
        # Fall back to GitHub Releases API below.
    }

    try {
        $apiResp = Invoke-RestMethod -UseBasicParsing -Uri "https://api.github.com/repos/$RepoSlug/releases/latest"
        if ($apiResp -and -not [string]::IsNullOrWhiteSpace($apiResp.tag_name)) {
            return $apiResp.tag_name.Trim()
        }
    } catch {
        # Fall back to prerelease-capable endpoints below when no stable release exists yet.
    }

    try {
        $atomResp = Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/$RepoSlug/releases.atom"
        if ($atomResp -and $atomResp.Content -match '/releases/tag/([^"/?#<]+)') {
            return [System.Uri]::UnescapeDataString($Matches[1]).Trim()
        }
    } catch {
        # Fall back to GitHub Releases list API below.
    }

    try {
        $listResp = Invoke-RestMethod -UseBasicParsing -Uri "https://api.github.com/repos/$RepoSlug/releases?per_page=1"
        if ($listResp -is [System.Array] -and $listResp.Count -gt 0 -and -not [string]::IsNullOrWhiteSpace($listResp[0].tag_name)) {
            return $listResp[0].tag_name.Trim()
        } elseif ($listResp -and -not [string]::IsNullOrWhiteSpace($listResp.tag_name)) {
            return $listResp.tag_name.Trim()
        }
    } catch {
        throw "Could not resolve latest release tag for ${RepoSlug}: $_"
    }

    throw "Could not resolve latest release tag for $RepoSlug"
}

$arch = Get-CollectorArch
$assetName = "agy-fairshare-windows-$arch.exe"

if (-not (Test-Path -LiteralPath $InstallDir)) {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
}
$InstallDir = (Resolve-Path -LiteralPath $InstallDir).Path
$targetExe = Join-Path $InstallDir "agy-fairshare.exe"
$stagedExe = Join-Path $InstallDir (".agy-fairshare.exe.tmp." + [System.Guid]::NewGuid().ToString("N"))
$tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-fairshare-install-" + [System.Guid]::NewGuid().ToString("N"))

try {
    New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

    if ($FromSource) {
        $goCmd = Get-Command go -ErrorAction SilentlyContinue
        if (-not $goCmd) {
            throw "-FromSource requires Go to be installed and available in PATH."
        }
        $collectorDir = Resolve-CollectorDir
        Write-Host "Building agy-fairshare from source (windows/$arch)..."

        $ldflags = "-s -w"
        if ($Version -ne "latest") {
            $cleanVer = $Version.TrimStart("v")
            $ldflags = "-s -w -X main.Version=$cleanVer"
        }

        $prevCgo = $env:CGO_ENABLED
        $prevGoos = $env:GOOS
        $prevGoarch = $env:GOARCH
        try {
            $env:CGO_ENABLED = "0"
            $env:GOOS = "windows"
            $env:GOARCH = $arch
            Push-Location $collectorDir
            try {
                & go build -trimpath -ldflags $ldflags -o $stagedExe ./cmd/agy-fairshare
                if ($LASTEXITCODE -ne 0) {
                    throw "go build failed with exit code $LASTEXITCODE"
                }
            } finally {
                Pop-Location
            }
        } finally {
            $env:CGO_ENABLED = $prevCgo
            $env:GOOS = $prevGoos
            $env:GOARCH = $prevGoarch
        }
    } else {
        if ($Version -eq "latest") {
            $resolvedTag = Resolve-LatestReleaseTag -RepoSlug $Repo
            $baseUrl = "https://github.com/$Repo/releases/download/$resolvedTag"
        } else {
            $baseUrl = "https://github.com/$Repo/releases/download/$Version"
        }

        $downloadedExe = Join-Path $tempDir $assetName
        $checksumsPath = Join-Path $tempDir "checksums.txt"

        Write-Host "Downloading $assetName from $baseUrl..."
        Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/$assetName" -OutFile $downloadedExe
        Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/checksums.txt" -OutFile $checksumsPath

        $expectedSha = $null
        foreach ($line in (Get-Content -Path $checksumsPath)) {
            if ($line -match '^\s*([0-9a-fA-F]{64})\s+[*]?(.+?)\s*$') {
                $hash = $Matches[1].ToLowerInvariant()
                $file = $Matches[2].Trim()
                if ($file.StartsWith("./")) {
                    $file = $file.Substring(2)
                }
                if ($file -eq $assetName) {
                    $expectedSha = $hash
                    break
                }
            }
        }

        if (-not $expectedSha) {
            throw "checksums.txt does not contain an entry for $assetName"
        }

        $actualSha = (Get-FileHash -LiteralPath $downloadedExe -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualSha -ne $expectedSha) {
            throw "SHA-256 mismatch for $assetName (expected: $expectedSha, actual: $actualSha)"
        }

        Write-Host "Verified SHA-256 ($actualSha)"
        Copy-Item -LiteralPath $downloadedExe -Destination $stagedExe -Force
    }

    $wasRunning = $false
    $wasInstalled = $false
    if (Test-Path -LiteralPath $targetExe) {
        $statusProbed = $false
        try {
            $jsonLines = & $targetExe service status --json 2>$null
            if ($LASTEXITCODE -eq 0 -and $jsonLines) {
                $status = ($jsonLines -join "`n") | ConvertFrom-Json
                if ($null -ne $status) {
                    $statusProbed = $true
                    if ($status.installed -eq $true) {
                        $wasInstalled = $true
                    }
                    if ($status.running -eq $true) {
                        $wasRunning = $true
                    }
                }
            }
        } catch {
            # Fall back to legacy plain-text status probe if --json is unsupported.
        }
        if (-not $statusProbed) {
            try {
                $statusLines = & $targetExe service status 2>$null
                $statusText = ($statusLines -join "`n")
                if ($statusText -match 'Installed:\s*true') {
                    $wasInstalled = $true
                }
                if ($statusText -match 'Running:\s*true') {
                    $wasRunning = $true
                }
            } catch {
                # Ignore status probe errors on older or broken binaries.
            }
        }

        $activeProcs = @(Get-Process -Name "agy-fairshare" -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.Equals($targetExe, [System.StringComparison]::OrdinalIgnoreCase) })
        if ($activeProcs.Count -gt 0) {
            $wasRunning = $true
        }

        if ($wasRunning -or $wasInstalled) {
            Write-Host "Stopping existing agy-fairshare service..."
            try {
                & $targetExe service stop | Out-Null
            } catch {
                # Continue even if task was already stopped.
            }
            $remainingProcs = @(Get-Process -Name "agy-fairshare" -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.Equals($targetExe, [System.StringComparison]::OrdinalIgnoreCase) })
            foreach ($proc in $remainingProcs) {
                try {
                    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
                } catch {
                    # Best-effort fallback if older binary left process running.
                }
            }
            Start-Sleep -Milliseconds 500
        }
    }

    $moved = $false
    for ($attempt = 1; $attempt -le 10; $attempt++) {
        try {
            Move-Item -LiteralPath $stagedExe -Destination $targetExe -Force
            $moved = $true
            break
        } catch {
            if ($attempt -eq 10) {
                throw "Failed to replace $targetExe after stopping service (file may still be locked): $_"
            }
            Start-Sleep -Milliseconds 300
        }
    }
    Write-Host "Installed $targetExe"
    try {
        & $targetExe version
    } catch {
        # Non-fatal if invoked across incompatible arch emulation.
    }

    if ($wasRunning) {
        Write-Host "Restarting agy-fairshare service..."
        & $targetExe service start
        if ($LASTEXITCODE -ne 0) {
            throw "agy-fairshare service start failed with exit code $LASTEXITCODE"
        }
    }

    $pluginJson = Join-Path $env:USERPROFILE ".gemini\config\plugins\agy-fairshare\plugin.json"
    if (Test-Path $pluginJson) {
        Write-Host "Refreshing installed Antigravity plugin..."
        & $targetExe install-plugin
        if ($LASTEXITCODE -ne 0) {
            throw "agy-fairshare install-plugin failed with exit code $LASTEXITCODE"
        }
    }

    $normalizedInstallDir = $InstallDir.TrimEnd("\")
    $envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
    if (-not $envKey) {
        $envKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Environment")
    }
    try {
        $rawUserPath = $envKey.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if ($null -eq $rawUserPath) {
            $rawUserPath = ""
        }
        $existingEntries = @()
        if (-not [string]::IsNullOrEmpty([string]$rawUserPath)) {
            $existingEntries = ([string]$rawUserPath).Split(";") | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
        }
        $alreadyInUserPath = $false
        foreach ($entry in $existingEntries) {
            $expandedEntry = [Environment]::ExpandEnvironmentVariables($entry.Trim()).TrimEnd("\")
            if ($expandedEntry.Equals($normalizedInstallDir, [System.StringComparison]::OrdinalIgnoreCase)) {
                $alreadyInUserPath = $true
                break
            }
        }

        if (-not $alreadyInUserPath) {
            $newUserPath = if ($existingEntries.Count -gt 0) {
                ($existingEntries -join ";") + ";" + $InstallDir
            } else {
                $InstallDir
            }
            $envKey.SetValue("Path", $newUserPath, [Microsoft.Win32.RegistryValueKind]::ExpandString)
            Write-Host "Added $InstallDir to User PATH (REG_EXPAND_SZ preserved)."
        }
    } finally {
        if ($envKey) {
            $envKey.Dispose()
        }
    }

    $procEntries = @()
    if (-not [string]::IsNullOrEmpty($env:Path)) {
        $procEntries = $env:Path.Split(";") | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    }
    $alreadyInProcPath = $false
    foreach ($entry in $procEntries) {
        if ($entry.Trim().TrimEnd("\").Equals($normalizedInstallDir, [System.StringComparison]::OrdinalIgnoreCase)) {
            $alreadyInProcPath = $true
            break
        }
    }
    if (-not $alreadyInProcPath) {
        $env:Path = if ([string]::IsNullOrEmpty($env:Path)) { $InstallDir } else { "$InstallDir;$env:Path" }
    }

    Write-Host ""
    Write-Host "Next steps:"
    if ($wasRunning) {
        Write-Host "  agy-fairshare doctor"
    } else {
        Write-Host "  agy-fairshare enroll --hub <HUB_URL> --code <ENROLL_CODE>"
        Write-Host "  agy-fairshare install-plugin"
        Write-Host "  agy-fairshare service install"
        Write-Host "  agy-fairshare doctor"
    }
} finally {
    if (Test-Path -LiteralPath $stagedExe) {
        Remove-Item -LiteralPath $stagedExe -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $tempDir) {
        Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
