#Requires -Version 7.2
<#
.SYNOPSIS
Builds the slim desktop forwarder (otelcol-ci) from collector/builder-config.yaml.

.DESCRIPTION
Installs the pinned OpenTelemetry Collector Builder (OCB) with `go install` if it is not on PATH, then builds for the
requested target. Requires Go. The binary is written to collector/_build/<target>/otelcol-ci[.exe].

.PARAMETER Target
A VS Code platform target: win32-x64, win32-arm64, darwin-x64, darwin-arm64, or linux-x64. Defaults to this machine.
#>
[CmdletBinding()]
param(
    [ValidateSet('win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64', 'linux-x64')]
    [string] $Target
)

$ErrorActionPreference = 'Stop'
$collector = Join-Path $PSScriptRoot '..' 'collector'
$manifest = Join-Path $collector 'builder-config.yaml'
$version = (Select-String -LiteralPath $manifest -Pattern '^\s+version:\s*(\S+)').Matches[0].Groups[1].Value
if (-not $Target) {
    $os = if ($IsWindows) { 'win32' } elseif ($IsMacOS) { 'darwin' } else { 'linux' }
    $arch = if ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq 'Arm64') { 'arm64' } else { 'x64' }
    $Target = "$os-$arch"
}
$goos, $goarch = switch ($Target) {
    'win32-x64' { 'windows', 'amd64' } 'win32-arm64' { 'windows', 'arm64' } 'darwin-x64' { 'darwin', 'amd64' }
    'darwin-arm64' { 'darwin', 'arm64' } 'linux-x64' { 'linux', 'amd64' }
}

if (-not (Get-Command builder -ErrorAction SilentlyContinue)) {
    go install "go.opentelemetry.io/collector/cmd/builder@v$version"
    if ($LASTEXITCODE -ne 0) { throw "Could not install the OpenTelemetry Collector Builder v$version." }
    $env:PATH = "$(go env GOPATH)/bin$([IO.Path]::PathSeparator)$env:PATH"
}

$output = Join-Path $collector '_build' $Target
$binary = Join-Path $output ($goos -eq 'windows' ? 'otelcol-ci.exe' : 'otelcol-ci')
Push-Location $collector
try {
    # Generate the sources once (into output_path), then cross-compile; strict versioning rejects silent upgrades.
    builder --config $manifest --skip-compilation --skip-strict-versioning=false
    if ($LASTEXITCODE -ne 0) { throw 'The forwarder sources could not be generated.' }
    Push-Location (Join-Path $collector '_build')
    try {
        $env:GOOS = $goos; $env:GOARCH = $goarch; $env:CGO_ENABLED = '0'
        go build -trimpath -ldflags '-s -w' -o $binary .
        if ($LASTEXITCODE -ne 0) { throw "The forwarder build for $Target failed." }
    } finally { Pop-Location }
} finally {
    Pop-Location
    Remove-Item Env:GOOS, Env:GOARCH, Env:CGO_ENABLED -ErrorAction SilentlyContinue
}
Write-Host "Built $binary ($([Math]::Round((Get-Item -LiteralPath $binary).Length / 1MB, 1)) MiB)."
$binary
