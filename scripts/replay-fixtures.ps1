#Requires -Version 7.2
<#
.SYNOPSIS
Replays recorded or synthetic Copilot OTLP fixtures through a collector and compares the output with an expectation.

.DESCRIPTION
Each fixture in fixtures/copilot-otlp is a JSONL file with one OTLP/JSON envelope per line (the Collector file
exporter format) and a matching .expect.json that names one or more expectations: the records kept, attribute values
that must be present, attributes that must be absent, and text that must never reach the output.

Before sending, the script gives every trace, span, and session ID a fresh value for this run, moves the timestamps so
the newest record is "now", and sets the resource attribute copilot_insights.config.version to replay-<run>-<fixture> so the
output of this run can be found. It never launches VS Code or calls a model.

.PARAMETER Expectation
The expectation to check, for example "local". Fixtures without it are skipped.

.PARAMETER AgentNameKey
The CI_AGENT_NAME_KEY the collector runs with, used to compute expected agent-name hashes ({agentHash:<name>}).

.PARAMETER ControlEndpoint
The windowregistry control API of a window-gated forwarder. Windows listed in the expectation are registered before
sending and removed afterwards.

.PARAMETER PrepareOnly
Return the prepared payloads without contacting a collector.

.PARAMETER SkipSend
Compare existing output for -RunId without sending anything.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $Expectation,
    [string[]] $Fixture = @(Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot '..' 'fixtures' 'copilot-otlp') -Filter '*.jsonl' | ForEach-Object FullName),
    [string] $Endpoint = 'http://localhost:4318',
    [string] $HealthEndpoint = 'http://localhost:13133/',
    [string] $OutputPath = (Join-Path $PSScriptRoot '..' 'deploy' 'local' '.data' 'vscode-telemetry.jsonl'),
    [string] $MetricsPath = (Join-Path $PSScriptRoot '..' 'deploy' 'local' '.data' 'vscode-metrics.jsonl'),
    [string] $ExpectedOrganizationId = 'local-vscode',
    [string] $AgentNameKey,
    [string] $ControlEndpoint,
    [string] $ControlToken,
    [int] $TimeoutSeconds = 30,
    [int] $SettleSeconds = 2,
    [string] $RunId = [Guid]::NewGuid().ToString('N'),
    [switch] $PrepareOnly,
    [switch] $SkipSend
)

$ErrorActionPreference = 'Stop'

function Get-AttributeText($attribute) {
    $value = $attribute.value
    foreach ($kind in 'stringValue', 'intValue', 'boolValue', 'doubleValue') {
        if ($value -is [Collections.IDictionary] -and $value.Contains($kind)) { return [string]$value[$kind] }
        if ($value -isnot [Collections.IDictionary] -and $value.PSObject.Properties[$kind]) { return [string]$value.$kind }
    }
    $null
}
function ConvertTo-AttributeMap($attributes) {
    $map = @{}
    foreach ($attribute in @($attributes)) { if ($attribute) { $map[$attribute.key] = Get-AttributeText $attribute } }
    $map
}
function Get-Member($object, [string] $name) {
    if ($null -eq $object) { return $null }
    if ($object -is [Collections.IDictionary]) { return $object[$name] }
    $property = $object.PSObject.Properties[$name]
    if ($property) { $property.Value } else { $null }
}

function Get-AgentHash([string] $name) {
    if (-not $AgentNameKey) { throw 'The expectation needs -AgentNameKey to compute an agent-name hash.' }
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes("${AgentNameKey}:$name"))).ToLowerInvariant()
}

$sessionSuffix = $RunId.Substring(0, 12)
function Resolve-Placeholder([string] $value) {
    if ($value -eq '{organization}') { return $ExpectedOrganizationId }
    if ($value -match '^\{(session|conversation):(.+)\}$') { return "$($Matches[2])-$sessionSuffix" }
    if ($value -match '^\{agentHash:(.+)\}$') { return Get-AgentHash $Matches[1] }
    $value
}

function Read-Fixture([string] $path) {
    $lines = @(Get-Content -LiteralPath $path | Where-Object { $_.Trim() })
    @($lines | ForEach-Object { $_ | ConvertFrom-Json -AsHashtable -Depth 64 })
}

function Get-Timestamps($node, [Collections.Generic.List[long]] $values) {
    if ($node -is [Collections.IDictionary]) {
        foreach ($key in @($node.Keys)) {
            if ($key -like '*UnixNano' -and $node[$key] -is [string]) { $values.Add([long]$node[$key]) }
            else { Get-Timestamps $node[$key] $values }
        }
    } elseif ($node -is [Collections.IList]) { foreach ($item in $node) { Get-Timestamps $item $values } }
}

function Update-Envelope($node, [long] $shift, [hashtable] $ids, [string] $configVersion) {
    if ($node -is [Collections.IDictionary]) {
        # Copilot session ids (the Agent Host's gen_ai.conversation.id) are unique to the run, like window ids.
        if ($node['key'] -in 'gen_ai.conversation.id', 'conversation_id' -and $node['value'] -is [Collections.IDictionary] -and $node['value']['stringValue']) {
            $node['value']['stringValue'] = "$($node['value']['stringValue'])-$sessionSuffix"
            return
        }
        foreach ($key in @($node.Keys)) {
            $value = $node[$key]
            if ($key -like '*UnixNano' -and $value -is [string]) { $node[$key] = [string]([long]$value + $shift) }
            elseif ($key -in 'traceId', 'spanId', 'parentSpanId' -and $value -is [string] -and $value) {
                if (-not $ids.ContainsKey($value)) {
                    $ids[$value] = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes($value.Length / 2)).ToLowerInvariant()
                }
                $node[$key] = $ids[$value]
            } elseif ($key -eq 'resource' -and $value -is [Collections.IDictionary]) {
                $attributes = [Collections.Generic.List[object]]::new()
                foreach ($attribute in @($value['attributes'])) {
                    if (-not $attribute -or $attribute.key -eq 'copilot_insights.config.version') { continue }
                    if ($attribute.key -eq 'session.id') { $attribute.value.stringValue = "$($attribute.value.stringValue)-$sessionSuffix" }
                    $attributes.Add($attribute)
                }
                $attributes.Add(@{ key = 'copilot_insights.config.version'; value = @{ stringValue = $configVersion } })
                $value['attributes'] = $attributes.ToArray()
            } else { Update-Envelope $value $shift $ids $configVersion }
        }
    } elseif ($node -is [Collections.IList]) { foreach ($item in $node) { Update-Envelope $item $shift $ids $configVersion } }
}

function Get-Signal($envelope) {
    if ($envelope.Contains('resourceSpans')) { 'traces' } elseif ($envelope.Contains('resourceMetrics')) { 'metrics' }
    elseif ($envelope.Contains('resourceLogs')) { 'logs' } else { throw 'A fixture line is not an OTLP traces, metrics, or logs envelope.' }
}

function Get-OutputRecords($batches, [string] $configVersion) {
    $result = @{ resources = [Collections.Generic.List[object]]::new(); spans = [Collections.Generic.List[object]]::new()
        metrics = [Collections.Generic.List[object]]::new(); logs = [Collections.Generic.List[object]]::new() }
    foreach ($batch in $batches) {
        foreach ($pair in @(@('resourceSpans', 'scopeSpans', 'spans'), @('resourceMetrics', 'scopeMetrics', 'metrics'), @('resourceLogs', 'scopeLogs', 'logRecords'))) {
            foreach ($resourceRecord in @(Get-Member $batch $pair[0])) {
                if (-not $resourceRecord) { continue }
                $resourceAttributes = ConvertTo-AttributeMap (Get-Member (Get-Member $resourceRecord 'resource') 'attributes')
                if ($resourceAttributes['copilot_insights.config.version'] -ne $configVersion) { continue }
                $result.resources.Add($resourceAttributes)
                foreach ($scope in @(Get-Member $resourceRecord $pair[1])) {
                    foreach ($record in @(Get-Member $scope $pair[2])) {
                        if (-not $record) { continue }
                        switch ($pair[2]) {
                            'spans' { $result.spans.Add(@{ name = $record.name; attributes = ConvertTo-AttributeMap $record.attributes }) }
                            'logRecords' { $result.logs.Add(@{ attributes = ConvertTo-AttributeMap $record.attributes }) }
                            'metrics' {
                                $points = foreach ($kind in 'sum', 'gauge', 'histogram', 'exponentialHistogram', 'summary') { @(Get-Member (Get-Member $record $kind) 'dataPoints') }
                                $result.metrics.Add(@{ name = $record.name; points = @($points | Where-Object { $_ } | ForEach-Object { ConvertTo-AttributeMap $_.attributes }) })
                            }
                        }
                    }
                }
            }
        }
    }
    $result
}

function Get-SignalAttributeSets($records, [string] $signal) {
    switch ($signal) {
        'resource' { @($records.resources) }
        'span' { @($records.spans | ForEach-Object { $_.attributes }) }
        'log' { @($records.logs | ForEach-Object { $_.attributes }) }
        'metric' { @($records.metrics | ForEach-Object { $_.points }) }
        default { throw "Unknown expectation signal '$signal'." }
    }
}

function Test-Records($expected, $records, [string[]] $rawLines) {
    $failures = [Collections.Generic.List[string]]::new()
    $spanNames = (@($records.spans | ForEach-Object name | Sort-Object) -join ',')
    $wantSpans = (@($expected.spans | Sort-Object) -join ',')
    if ($spanNames -ne $wantSpans) { $failures.Add("Spans kept: expected [$wantSpans], got [$spanNames].") }
    $metricNames = (@($records.metrics | ForEach-Object name | Sort-Object -Unique) -join ',')
    $wantMetrics = (@($expected.metrics | Sort-Object -Unique) -join ',')
    if ($metricNames -ne $wantMetrics) { $failures.Add("Metrics kept: expected [$wantMetrics], got [$metricNames].") }
    $logNames = (@($records.logs | ForEach-Object { $_.attributes['event.name'] } | Sort-Object) -join ',')
    $wantLogs = (@($expected.logs | Sort-Object) -join ',')
    if ($logNames -ne $wantLogs) { $failures.Add("Log events kept: expected [$wantLogs], got [$logNames].") }

    foreach ($check in @($expected.present)) {
        if (-not $check) { continue }
        $value = Resolve-Placeholder $check.value
        $where = if ($check.where) { $check.where } else { @{} }
        $candidates = @(Get-SignalAttributeSets $records $check.signal | Where-Object {
                $attributes = $_
                -not @(@($where.Keys) | Where-Object { $attributes[$_] -ne $where[$_] })
            })
        if (-not $candidates) { $failures.Add("No $($check.signal) matches $($where | ConvertTo-Json -Compress) for $($check.attribute)."); continue }
        if (-not @($candidates | Where-Object { $_[$check.attribute] -ceq $value })) {
            $seen = @($candidates | ForEach-Object { $_[$check.attribute] } | Sort-Object -Unique) -join ', '
            $failures.Add("Expected $($check.signal) attribute $($check.attribute) = '$value', got [$seen].")
        }
    }
    foreach ($check in @($expected.absentAttributes)) {
        if (-not $check) { continue }
        $where = if ($check.where) { $check.where } else { @{} }
        $matching = @(Get-SignalAttributeSets $records $check.signal | Where-Object {
                $attributes = $_
                -not @(@($where.Keys) | Where-Object { $attributes[$_] -ne $where[$_] })
            })
        if (@($matching | Where-Object { $_.ContainsKey($check.attribute) })) {
            $failures.Add("Attribute $($check.attribute) must not appear on any $($check.signal)$(if ($check.where) { " matching $($where | ConvertTo-Json -Compress)" }).")
        }
    }
    foreach ($text in @($expected.absentText)) {
        if ($text -and @($rawLines | Where-Object { $_.Contains($text) })) { $failures.Add("Text '$text' reached the output.") }
    }
    $failures
}

function Read-OutputLines([string] $path, [string] $configVersion) {
    if (-not (Test-Path -LiteralPath $path)) { return @() }
    $content = Get-Content -LiteralPath $path -Raw
    if (-not $content) { return @() }
    $last = $content.LastIndexOf("`n")
    if ($last -lt 0) { return @() }
    @($content.Substring(0, $last) -split "`n" | Where-Object { $_.Contains($configVersion) })
}

function Invoke-Control([string] $method, [string] $path, $body) {
    $headers = @{ 'X-Copilot-Insights-Token' = $ControlToken }
    $parameters = @{ Method = $method; Uri = '{0}{1}' -f $ControlEndpoint.TrimEnd('/'), $path; Headers = $headers; SkipHttpErrorCheck = $true; TimeoutSec = 10 }
    if ($null -ne $body) { $parameters.Body = $body | ConvertTo-Json -Compress; $parameters.ContentType = 'application/json' }
    $response = Invoke-WebRequest @parameters
    if ($response.StatusCode -ne 204) { throw "Control API $method $path returned HTTP $($response.StatusCode)." }
}

$prepared = foreach ($path in $Fixture) {
    $configVersion = "replay-$RunId-$([IO.Path]::GetFileNameWithoutExtension($path))"
    $expectPath = [IO.Path]::ChangeExtension($path, '.expect.json')
    if (-not (Test-Path -LiteralPath $expectPath)) { throw "Fixture $path has no expectation file $expectPath." }
    $expectations = (Get-Content -LiteralPath $expectPath -Raw | ConvertFrom-Json -AsHashtable).expectations
    if (-not $expectations.Contains($Expectation)) { continue }
    $envelopes = Read-Fixture $path
    $timestamps = [Collections.Generic.List[long]]::new()
    Get-Timestamps $envelopes $timestamps
    $nowNs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() * 1000000L
    $shift = if ($timestamps.Count) { $nowNs - ($timestamps | Measure-Object -Maximum).Maximum } else { 0 }
    $ids = @{}
    foreach ($envelope in $envelopes) { Update-Envelope $envelope $shift $ids $configVersion }
    [pscustomobject]@{ Name = [IO.Path]::GetFileNameWithoutExtension($path); Expected = $expectations[$Expectation]; Envelopes = $envelopes; ConfigVersion = $configVersion }
}
if (-not $prepared) { throw "No fixture defines the expectation '$Expectation'." }
if ($PrepareOnly) { return $prepared }

if (-not $SkipSend) {
    if ($HealthEndpoint) {
        $healthDeadline = (Get-Date).AddSeconds($TimeoutSeconds)
        do {
            $healthy = $false
            try { $healthy = (Invoke-WebRequest -Uri $HealthEndpoint -SkipHttpErrorCheck -TimeoutSec 5).StatusCode -eq 200 } catch { $healthy = $false }
            if (-not $healthy) { Start-Sleep -Milliseconds 500 }
        } while (-not $healthy -and (Get-Date) -lt $healthDeadline)
        if (-not $healthy) { throw "Collector health endpoint did not respond ($HealthEndpoint)." }
    }
    foreach ($item in $prepared) {
        foreach ($window in @($item.Expected.windows)) {
            if (-not $window) { continue }
            if (-not $ControlEndpoint) { throw "Expectation '$Expectation' registers windows; pass -ControlEndpoint and -ControlToken." }
            $startMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + [long]($window.startOffsetMs ?? -600000)
            Invoke-Control 'PUT' "/v1/windows/$(Resolve-Placeholder $window.session)" @{ project = $window.project; startTime = $startMs; ttlSeconds = 120 }
        }
        foreach ($session in @($item.Expected.sessions)) {
            if (-not $session) { continue }
            if (-not $ControlEndpoint) { throw "Expectation '$Expectation' registers sessions; pass -ControlEndpoint and -ControlToken." }
            $startMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + [long]($session.startOffsetMs ?? -600000)
            $body = @{ project = $session.project; startTime = $startMs; ttlSeconds = 3600 }
            if ($session.windowId) { $body.windowId = Resolve-Placeholder $session.windowId }
            Invoke-Control 'PUT' "/v1/sessions/$(Resolve-Placeholder $session.id)" $body
        }
        foreach ($envelope in $item.Envelopes) {
            $uri = '{0}/v1/{1}' -f $Endpoint.TrimEnd('/'), (Get-Signal $envelope)
            $response = Invoke-WebRequest -Method Post -Uri $uri -ContentType 'application/json' -Body ($envelope | ConvertTo-Json -Depth 64 -Compress) -SkipHttpErrorCheck -MaximumRedirection 0 -TimeoutSec 30
            if ($response.StatusCode -ne 200) { throw "$uri returned HTTP $($response.StatusCode) for fixture $($item.Name)." }
        }
    }
}

$failures = 0
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
foreach ($item in $prepared) {
    $expected = $item.Expected
    $wantRecords = @($expected.spans).Count + @($expected.logs).Count + @($expected.metrics).Count
    do {
        Start-Sleep -Milliseconds 500
        $lines = @(Read-OutputLines $OutputPath $item.ConfigVersion) + @(Read-OutputLines $MetricsPath $item.ConfigVersion)
        $records = Get-OutputRecords @($lines | ForEach-Object { $_ | ConvertFrom-Json -Depth 64 }) $item.ConfigVersion
        $have = $records.spans.Count + $records.logs.Count + @($records.metrics | ForEach-Object name | Sort-Object -Unique).Count
    } while ($have -lt $wantRecords -and (Get-Date) -lt $deadline)
    # Records that should have been dropped may arrive later than the kept ones.
    Start-Sleep -Seconds $SettleSeconds
    $lines = @(Read-OutputLines $OutputPath $item.ConfigVersion) + @(Read-OutputLines $MetricsPath $item.ConfigVersion)
    $records = Get-OutputRecords @($lines | ForEach-Object { $_ | ConvertFrom-Json -Depth 64 }) $item.ConfigVersion
    $problems = @(Test-Records $expected $records $lines)
    if ($problems) {
        $failures++
        Write-Host "FAIL  $($item.Name) [$Expectation]" -ForegroundColor Red
        $problems | ForEach-Object { Write-Host "      $_" -ForegroundColor Red }
    } else { Write-Host "PASS  $($item.Name) [$Expectation]" -ForegroundColor Green }
    if (-not $SkipSend -and $ControlEndpoint) {
        foreach ($window in @($expected.windows)) { if ($window) { Invoke-Control 'DELETE' "/v1/windows/$(Resolve-Placeholder $window.session)" $null } }
        foreach ($session in @($expected.sessions)) { if ($session) { Invoke-Control 'DELETE' "/v1/sessions/$(Resolve-Placeholder $session.id)" $null } }
    }
}
if ($failures) { throw "$failures fixture replay(s) did not match expectation '$Expectation' (run $RunId)." }
Write-Host "All fixture replays match expectation '$Expectation' (run $RunId)." -ForegroundColor Green
