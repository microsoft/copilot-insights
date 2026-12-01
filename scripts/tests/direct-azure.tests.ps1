#Requires -Version 7.2
<#
.SYNOPSIS
Runs the direct Azure Monitor profile against a stand-in ingestion endpoint and checks what would be sent.

.DESCRIPTION
Starts a local HTTP listener in place of Application Insights ingestion, runs the forwarder (-Collector) with
base.yaml + direct-azure.yaml pointed at it, posts the verify.ps1 fixtures (with their canaries), and checks the
exported envelopes: the approved records arrive with the configured organization, no canary arrives, and the
connection string never appears in the forwarder's log. Nothing leaves the machine.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $Collector,
    [int] $TimeoutSeconds = 60
)

$ErrorActionPreference = 'Stop'
$root = Join-Path $PSScriptRoot '..' '..'
$work = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) "copilot-insights-direct-$([Guid]::NewGuid().ToString('N').Substring(0, 8))")
$capture = Join-Path $work 'ingestion.jsonl'
$log = Join-Path $work 'forwarder.log'
$failures = 0
function Assert-That([bool] $condition, [string] $message) {
    if ($condition) { Write-Host "PASS  $message" -ForegroundColor Green } else { $script:failures++; Write-Host "FAIL  $message" -ForegroundColor Red }
}

$probe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0); $probe.Start(); $port = $probe.LocalEndpoint.Port; $probe.Stop()
$listener = Start-ThreadJob -ArgumentList $port, $capture -ScriptBlock {
    param($port, $capture)
    $http = [Net.HttpListener]::new()
    $http.Prefixes.Add("http://localhost:$port/")
    $http.Start()
    while ($http.IsListening) {
        $context = $http.GetContext()
        if ($context.Request.Url.AbsolutePath -eq '/__stop') { $context.Response.Close(); $http.Stop(); break }
        $stream = $context.Request.InputStream
        if ($context.Request.Headers['Content-Encoding'] -eq 'gzip') { $stream = [IO.Compression.GZipStream]::new($stream, [IO.Compression.CompressionMode]::Decompress) }
        $body = [IO.StreamReader]::new($stream).ReadToEnd()
        [IO.File]::AppendAllText($capture, $body.TrimEnd() + "`n")
        $response = [Text.Encoding]::UTF8.GetBytes('{"itemsReceived":1,"itemsAccepted":1,"errors":[]}')
        $context.Response.ContentType = 'application/json'
        $context.Response.OutputStream.Write($response, 0, $response.Length)
        $context.Response.Close()
    }
}

$instrumentationKey = [Guid]::NewGuid().ToString()
$connectionString = "InstrumentationKey=$instrumentationKey;IngestionEndpoint=http://localhost:$port/"
$environment = @{
    APPLICATIONINSIGHTS_CONNECTION_STRING = $connectionString; CI_ORGANIZATION_ID = 'contoso-direct'
    CI_FORWARDER_PORT = '4329'; CI_FORWARDER_HEALTH_PORT = '13139'; CI_FORWARDER_LOG_PATH = $log
}
foreach ($name in $environment.Keys) { Set-Item "Env:$name" $environment[$name] }
$forwarder = Start-Process -FilePath $Collector -PassThru -ArgumentList @(
    "--config=$(Join-Path $root 'collector' 'config' 'base.yaml')", "--config=$(Join-Path $root 'collector' 'config' 'direct-azure.yaml')")
try {
    $payloads = & (Join-Path $root 'scripts' 'verify.ps1') -PayloadOnly
    $canary = ($payloads | ConvertTo-Json -Depth 32 -Compress) -replace '^.*?(CANARY-[a-f0-9]{32}).*$', '$1'
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    do { Start-Sleep -Milliseconds 500; $healthy = try { (Invoke-WebRequest 'http://127.0.0.1:13139/' -SkipHttpErrorCheck -TimeoutSec 2).StatusCode -eq 200 } catch { $false } } while (-not $healthy -and (Get-Date) -lt $deadline)
    Assert-That $healthy 'The direct profile starts with a connection string from the environment'
    foreach ($signal in @(@{ Path = 'v1/traces'; Body = $payloads.Traces }, @{ Path = 'v1/metrics'; Body = $payloads.Metrics }, @{ Path = 'v1/logs'; Body = $payloads.Logs })) {
        $response = Invoke-WebRequest -Method Post -Uri "http://127.0.0.1:4329/$($signal.Path)" -ContentType 'application/json' -Body ($signal.Body | ConvertTo-Json -Depth 32 -Compress) -SkipHttpErrorCheck
        Assert-That ($response.StatusCode -eq 200) "Forwarder accepted $($signal.Path)"
    }
    do { Start-Sleep -Milliseconds 500; $text = if (Test-Path -LiteralPath $capture) { Get-Content -LiteralPath $capture -Raw } else { '' } }
    while (-not ($text.Contains('"execute_hook"') -and $text.Contains('copilot_chat.user.feedback') -and $text.Contains('gen_ai.client.token.usage')) -and (Get-Date) -lt $deadline)
    Start-Sleep -Seconds 2
    $text = Get-Content -LiteralPath $capture -Raw
    Assert-That ($text.Contains($instrumentationKey)) 'Envelopes reached the stand-in ingestion endpoint for the configured resource'
    foreach ($name in 'invoke_agent', 'chat', 'execute_tool', 'execute_hook', 'copilot_chat.user.feedback', 'gen_ai.client.token.usage') {
        Assert-That ($text.Contains("`"$name`"")) "Approved record $name was exported"
    }
    Assert-That ($text.Contains('contoso-direct')) 'The configured organization is set on exported records'
    Assert-That (-not $text.Contains('CANARY-')) "No excluded canary value was exported ($canary)"
    Assert-That (-not $text.Contains('example.unapproved.metric')) 'Unapproved metrics were not exported'
    Assert-That (-not ((Get-Content -LiteralPath $log -Raw -ErrorAction SilentlyContinue) ?? '').Contains($instrumentationKey)) 'The connection string never appears in the forwarder log'
} finally {
    Stop-Process -Id $forwarder.Id -ErrorAction SilentlyContinue
    try { Invoke-WebRequest "http://localhost:$port/__stop" -TimeoutSec 5 | Out-Null } catch {}
    Wait-Job $listener -Timeout 10 | Out-Null; Remove-Job $listener -Force -ErrorAction SilentlyContinue
    foreach ($name in $environment.Keys) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
if ($failures) { throw "$failures direct Azure Monitor check(s) failed." }
Write-Host 'Direct Azure Monitor profile checks passed against a stand-in ingestion endpoint.' -ForegroundColor Green
