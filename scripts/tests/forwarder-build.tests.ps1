#Requires -Version 7.2
# Static checks for the slim forwarder build; no Go toolchain needed. CI also builds the binary and runs `validate`.
$ErrorActionPreference = 'Stop'
$root = Join-Path $PSScriptRoot '..' '..'
$manifest = Get-Content -LiteralPath (Join-Path $root 'collector' 'builder-config.yaml') -Raw
$failures = 0
$tests = 0

function Test-Case([string] $name, [scriptblock] $body) {
    $script:tests++
    try { & $body; Write-Host "PASS  $name" -ForegroundColor Green }
    catch { $script:failures++; Write-Host "FAIL  ${name}: $($_.Exception.Message)" -ForegroundColor Red }
}
function Assert-That([bool] $condition, [string] $message) { if (-not $condition) { throw $message } }

# Component type in a profile => module (or local package) path suffix in builder-config.yaml.
$modules = @{
    'receivers/otlp' = 'receiver/otlpreceiver'
    'processors/memory_limiter' = 'processor/memorylimiterprocessor'; 'processors/batch' = 'processor/batchprocessor'
    'processors/filter' = 'processor/filterprocessor'; 'processors/transform' = 'processor/transformprocessor'
    'processors/resource' = 'processor/resourceprocessor'; 'processors/windowgate' = 'components/windowgate'
    'exporters/otlp_grpc' = 'exporter/otlpexporter'; 'exporters/otlp' = 'exporter/otlpexporter'
    'exporters/otlp_http' = 'exporter/otlphttpexporter'; 'exporters/otlphttp' = 'exporter/otlphttpexporter'
    'exporters/file' = 'exporter/fileexporter'; 'exporters/azure_monitor' = 'exporter/azuremonitorexporter'
    'extensions/health_check' = 'extension/healthcheckextension'; 'extensions/azure_auth' = 'extension/azureauthextension'
    'extensions/oidc' = 'extension/oidcauthextension'
}

function Get-ComponentTypes([string] $path) {
    $section = $null
    foreach ($line in Get-Content -LiteralPath $path) {
        if ($line -match '^([a-z_]+):\s*(#.*)?$') { $section = $Matches[1]; continue }
        if ($section -in 'receivers', 'processors', 'exporters', 'extensions' -and $line -match '^  ([a-z_]+)(/[A-Za-z0-9_.-]+)?:') {
            "$section/$($Matches[1])"
        }
    }
}

Test-Case 'Every component a profile names is in the slim build' {
    foreach ($profile in Get-ChildItem -LiteralPath (Join-Path $root 'collector' 'config') -Filter '*.yaml') {
        foreach ($type in Get-ComponentTypes $profile.FullName | Sort-Object -Unique) {
            Assert-That $modules.ContainsKey($type) "$($profile.Name) uses $type, which has no known module; add it to builder-config.yaml and this map."
            $suffix = [regex]::Escape($modules[$type])
            Assert-That ($manifest -match "(?m)^\s+-\s+(gomod|import):\s+\S*$suffix(\s|$)" -or $manifest -match "(?m)^\s+import:\s+\S*$suffix\s*$") "$($profile.Name) uses $type, but builder-config.yaml lacks $($modules[$type])."
        }
    }
}

Test-Case 'Builder, Windows installer and companion pins match the Collector version in the Dockerfile' {
    $dockerfile = Get-Content -LiteralPath (Join-Path $root 'Dockerfile') -Raw
    Assert-That ($dockerfile -match 'opentelemetry-collector-contrib:(\d+)\.(\d+)\.(\d+)@') 'The Dockerfile no longer pins otelcol-contrib by version.'
    $minor = $Matches[2]; $version = "$($Matches[1]).$($Matches[2]).$($Matches[3])"
    $pin = [regex]::Escape($version)
    $setup = Get-Content -LiteralPath (Join-Path $root 'scripts' 'setup-client.ps1') -Raw
    $companion = Get-Content -LiteralPath (Join-Path $root 'extensions' 'project-context' 'src' 'forwarder-build.ts') -Raw
    Assert-That ($setup -match ('(?m)^\$CollectorVersion\s*=\s*''{0}''\s*$' -f $pin)) "Update setup-client.ps1 to Collector $version and its Windows AMD64 archive checksum."
    Assert-That ($setup -match '(?m)^\$CollectorSha256\s*=\s*''[a-f0-9]{64}''\s*$') 'setup-client.ps1 must pin a SHA-256 checksum.'
    Assert-That ($companion -match "(?m)^\s+collectorVersion:\s*'$pin',") "forwarder-build.ts collectorVersion must be $version."
    Assert-That ($manifest -match "(?m)^\s+version:\s*$pin\s*$") "builder-config.yaml dist.version must be $version."
    foreach ($match in [regex]::Matches($manifest, '(?m)^\s+-\s+gomod:\s+(\S+)\s+(v\S+)')) {
        $module, $moduleVersion = $match.Groups[1].Value, $match.Groups[2].Value
        if ($module -like 'go.opentelemetry.io/collector/confmap/*') { Assert-That ($moduleVersion -match '^v1\.\d+\.\d+$') "$module must use the stable v1 line."; continue }
        if ($module -like 'github.com/microsoft/copilot-insights/*') { continue }
        Assert-That ($moduleVersion -match "^v0\.$minor\.\d+$") "$module $moduleVersion does not match Collector $version."
    }
}

Test-Case 'The builder manifest has no unused components' {
    $used = @(Get-ChildItem -LiteralPath (Join-Path $root 'collector' 'config') -Filter '*.yaml' | ForEach-Object { Get-ComponentTypes $_.FullName } | ForEach-Object { $modules[$_] } | Sort-Object -Unique)
    foreach ($match in [regex]::Matches($manifest, '(?m)^\s+-\s+gomod:\s+(\S+)')) {
        $module = $match.Groups[1].Value
        if ($module -like '*/confmap/provider/*' -or $module -like 'github.com/microsoft/copilot-insights/*') { continue }
        Assert-That (@($used | Where-Object { $module.EndsWith($_) }).Count -ge 1) "$module is in builder-config.yaml but no profile uses it."
    }
}

Test-Case 'The window gate overlay repeats the base processor lists with only the gate added' {
    $read = {
        param($file)
        $lists = @{}
        $signal = $null
        foreach ($line in Get-Content -LiteralPath (Join-Path $root 'collector' 'config' $file)) {
            if ($line -match '^    (traces|metrics|logs):') { $signal = $Matches[1] }
            elseif ($signal -and $line -match '^      processors: \[(.+)\]') { $lists[$signal] = @($Matches[1] -split ',\s*') }
        }
        $lists
    }
    $base = & $read 'base.yaml'
    $gate = & $read 'windowgate.yaml'
    foreach ($signal in 'traces', 'metrics', 'logs') {
        Assert-That ($base.ContainsKey($signal) -and $gate.ContainsKey($signal)) "Missing $signal processors."
        $expected = [Collections.Generic.List[string]]::new([string[]]$base[$signal])
        $expected.Insert($expected.IndexOf('resource/client-project') + 1, 'windowgate')
        Assert-That (($gate[$signal] -join ',') -eq ($expected -join ',')) "windowgate.yaml $signal processors must be base.yaml's with windowgate after resource/client-project."
    }
}

if ($failures) { throw "$failures of $tests forwarder build tests failed." }
Write-Host "All $tests forwarder build tests passed." -ForegroundColor Green
