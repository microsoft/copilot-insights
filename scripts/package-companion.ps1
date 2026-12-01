#Requires -Version 7.2
<#
.SYNOPSIS
Packages the project companion as a VSIX and checks its contents.

.DESCRIPTION
Copies the collector profiles into the extension (forwarder/config/) so a companion and the forwarder it starts always
match, optionally writes the forwarder checksum table for a release, packages with a pinned @vscode/vsce, verifies the
VSIX file list and manifest, and writes a SHA-256 file next to it. Run `npm ci` in extensions/project-context first.

.PARAMETER ForwarderDirectory
A directory with release binaries named otelcol-ci-<target>[.exe]. Their SHA-256 values and -Release are compiled
into the companion (src/forwarder-build.ts), so it downloads only those exact files.
#>
[CmdletBinding()]
param(
    [string] $OutputPath,
    [string] $ForwarderDirectory,
    [string] $Release
)

$ErrorActionPreference = 'Stop'
$vsceVersion = '4.1.1'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$extension = Join-Path $root 'extensions' 'project-context'
$manifest = Get-Content -LiteralPath (Join-Path $extension 'package.json') -Raw | ConvertFrom-Json
if (-not $OutputPath) { $OutputPath = Join-Path $extension "$($manifest.name)-$($manifest.version).vsix" }
$OutputPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputPath)

if ($ForwarderDirectory) {
    if ($Release -notmatch '^\d+\.\d+\.\d+$') { throw '-Release must be the release version, such as 0.2.0.' }
    $collectorVersion = (Select-String -LiteralPath (Join-Path $root 'collector' 'builder-config.yaml') -Pattern '^\s+version:\s*(\S+)').Matches[0].Groups[1].Value
    $entries = foreach ($target in 'win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64', 'linux-x64') {
        $file = Join-Path $ForwarderDirectory ("otelcol-ci-$target" + $(if ($target -like 'win32-*') { '.exe' } else { '' }))
        if (-not (Test-Path -LiteralPath $file)) { throw "Missing forwarder build $file." }
        "    '$target': '$((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant())',"
    }
    @"
// Forwarder builds the companion may download. The release workflow rewrites this file with the published release
// tag and the SHA-256 of each platform binary; an empty table means no verified download is available.
export const FORWARDER_BUILD: { release: string; collectorVersion: string; sha256: Partial<Record<string, string>> } = {
  release: '$Release',
  collectorVersion: '$collectorVersion',
  sha256: {
$($entries -join "`n")
  },
};
"@ | Set-Content -LiteralPath (Join-Path $extension 'src' 'forwarder-build.ts') -NoNewline
    Write-Host "Wrote checksums for release $Release."
}

$configTarget = Join-Path $extension 'forwarder' 'config'
Remove-Item -LiteralPath (Join-Path $extension 'forwarder') -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $configTarget -Force | Out-Null
Copy-Item -Path (Join-Path $root 'collector' 'config' '*.yaml') -Destination $configTarget
Copy-Item -LiteralPath (Join-Path $root 'LICENSE') -Destination (Join-Path $extension 'LICENSE')

Push-Location $extension
try {
    npx --yes "@vscode/vsce@$vsceVersion" package --no-dependencies --out $OutputPath
    if ($LASTEXITCODE -ne 0) { throw 'vsce package failed.' }
} finally { Pop-Location }

Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($OutputPath)
try { $files = @($zip.Entries | ForEach-Object FullName) } finally { $zip.Dispose() }
$required = @('extension/package.json', 'extension/LICENSE.txt', 'extension/README.md', 'extension/out/extension.js', 'extension/out/forwarder-build.js') +
    @(Get-ChildItem -Path (Join-Path $root 'collector' 'config') -Filter '*.yaml' | ForEach-Object { "extension/forwarder/config/$($_.Name)" })
$missing = @($required | Where-Object { $_ -notin $files -and ($_ -ne 'extension/LICENSE.txt' -or 'extension/LICENSE' -notin $files) })
if ($missing) { throw "The VSIX lacks: $($missing -join ', ')." }
$unexpected = @($files | Where-Object { $_ -match '^extension/(src/|out/test/|node_modules/|tsconfig\.json$|package-lock\.json$)' -or $_ -match '\.(ts|vsix|map)$' })
if ($unexpected) { throw "The VSIX contains files it must not ship: $($unexpected -join ', ')." }
$packaged = $manifest
if ($packaged.main -ne './out/extension.js' -or $packaged.capabilities.untrustedWorkspaces.supported -ne $false) { throw 'The manifest entry point or workspace trust setting changed.' }

$hash = (Get-FileHash -LiteralPath $OutputPath -Algorithm SHA256).Hash.ToLowerInvariant()
"$hash  $([IO.Path]::GetFileName($OutputPath))" | Set-Content -LiteralPath "$OutputPath.sha256"
Write-Host "Packaged $OutputPath ($($files.Count) files, SHA-256 $hash)."
$OutputPath
