#Requires -Version 7.2
<#
.SYNOPSIS
Replaces identifying values in a Copilot OTLP recording with synthetic ones before it is committed as a fixture.

.DESCRIPTION
Reads a Collector file-exporter recording (one OTLP/JSON envelope per line) and writes a sanitized copy:

  - Trace and span IDs, session, conversation, tool-call and other ID attributes, and long hex hashes get synthetic
    values. The same input always maps to the same output within a file, so correlation is preserved.
  - Model names become example-model-<n>; agent, mode, tool, skill, server, user, and host names become
    example-<kind>-<n>, unless they are listed in -KeepValue (public built-in names).
  - Content-like attributes (messages, prompts, arguments, results, commands, hook input/output, descriptions), status
    messages, and log bodies become CANARY-content, so a replay proves the pipeline still drops them.
  - Any other string that is not a short identifier (paths, URLs, email addresses, free text) becomes "redacted".
  - Span names become "<operation> example", span event names become "example-event", and timestamps are moved so
    the recording starts at 2026-01-01T00:00:00Z.

The output still needs human review under the public-safe rules in CONTRIBUTING.md before it is committed.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $Path,
    [Parameter(Mandatory)] [string] $OutputPath,
    [string[]] $KeepValue = @('GitHub Copilot Chat', 'GitHub Copilot', 'copilot', 'agent', 'ask', 'edit', 'plan')
)

$ErrorActionPreference = 'Stop'
$baseNs = 1767225600000000000L
$keep = [Collections.Generic.HashSet[string]]::new([string[]]$KeepValue, [StringComparer]::Ordinal)
$maps = @{}
function Get-Mapped([string] $kind, [string] $value, [scriptblock] $format) {
    if (-not $maps.ContainsKey($kind)) { $maps[$kind] = @{} }
    $map = $maps[$kind]
    if (-not $map.ContainsKey($value)) { $map[$value] = & $format ($map.Count + 1) }
    $map[$value]
}
function Get-HexId([string] $kind, [string] $value, [int] $length) {
    Get-Mapped $kind $value { param($n) $n.ToString('x').PadLeft($length, '0') }
}

$contentKey = '(?i)(messages|prompt|content|arguments|result|instructions|description|command|hook_input|hook_output|body|query|text)$'
$nameKinds = [ordered]@{
    'gen_ai.agent.name' = 'agent'; 'copilot_chat.mode_name' = 'mode'; 'gen_ai.tool.name' = 'tool'
    'github.copilot.tool.parameters.skill_name' = 'skill'; 'github.copilot.tool.parameters.mcp_tool_name' = 'tool'
    'github.copilot.tool.parameters.mcp_server_name' = 'server'; 'user.name' = 'user'; 'process.user.name' = 'user'
    'host.name' = 'host'; 'enduser.id' = 'user'
}

function Convert-StringValue([string] $key, [string] $value) {
    if ($key -match $contentKey) { return 'CANARY-content' }
    if ($value -match '^[a-fA-F0-9]{32,}$') { return Get-HexId "hash$($value.Length)" $value $value.Length }
    if ($key -in 'gen_ai.request.model', 'gen_ai.response.model') {
        return Get-Mapped 'model' $value { param($n) "example-model-$n" }
    }
    if ($nameKinds.Contains($key)) {
        if ($keep.Contains($value)) { return $value }
        $kind = $nameKinds[$key]
        return Get-Mapped $kind $value { param($n) "example-$kind-$n" }
    }
    if ($key -match '(^|[._])(id)$') {
        $prefix = switch -Regex ($key) {
            '^session\.id$' { 'session' } 'conversation' { 'conv' } 'tool\.call' { 'call' } 'response' { 'resp' } default { 'id' }
        }
        return Get-Mapped $prefix $value { param($n) "$prefix-$($n.ToString('x').PadLeft(32, '0'))" }
    }
    if ($value -match '^[a-fA-F0-9]{32,}$') { return Get-HexId "hash$($value.Length)" $value $value.Length }
    if ($keep.Contains($value) -or $value -match '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$') { return $value }
    'redacted'
}

function Convert-Attributes($attributes) {
    foreach ($attribute in @($attributes)) {
        if (-not $attribute -or -not $attribute.value) { continue }
        if ($attribute.value.Contains('stringValue')) {
            $attribute.value.stringValue = Convert-StringValue $attribute.key ([string]$attribute.value.stringValue)
        } elseif ($attribute.value.Contains('arrayValue') -or $attribute.value.Contains('kvlistValue') -or $attribute.value.Contains('bytesValue')) {
            $attribute.value = @{ stringValue = if ($attribute.key -match $contentKey) { 'CANARY-content' } else { 'redacted' } }
        }
    }
}

function Get-MinimumTimestamp($node) {
    $minimum = [long]::MaxValue
    $stack = [Collections.Generic.Stack[object]]::new()
    $stack.Push($node)
    while ($stack.Count) {
        $current = $stack.Pop()
        if ($current -is [Collections.IDictionary]) {
            foreach ($key in $current.Keys) {
                if ($key -like '*UnixNano' -and $current[$key] -is [string] -and [long]$current[$key] -gt 0) { $minimum = [Math]::Min($minimum, [long]$current[$key]) }
                else { $stack.Push($current[$key]) }
            }
        } elseif ($current -is [Collections.IList]) { foreach ($item in $current) { $stack.Push($item) } }
    }
    $minimum
}

function Convert-Node($node, [long] $shift) {
    if ($node -is [Collections.IDictionary]) {
        foreach ($key in @($node.Keys)) {
            $value = $node[$key]
            if ($key -like '*UnixNano' -and $value -is [string]) { if ([long]$value -gt 0) { $node[$key] = [string]([long]$value + $shift) } }
            elseif ($key -eq 'traceId' -and $value) { $node[$key] = Get-HexId 'trace' $value 32 }
            elseif ($key -in 'spanId', 'parentSpanId' -and $value) { $node[$key] = Get-HexId 'span' $value 16 }
            elseif ($key -eq 'attributes') { Convert-Attributes $value }
            elseif ($key -eq 'body' -and $value -is [Collections.IDictionary]) { $node[$key] = @{ stringValue = 'CANARY-content' } }
            else { Convert-Node $value $shift }
        }
        if ($node.Contains('spanId') -and $node.Contains('name') -and $node.Contains('startTimeUnixNano')) {
            $operation = @($node.attributes | Where-Object { $_.key -eq 'gen_ai.operation.name' } | ForEach-Object { $_.value.stringValue }) | Select-Object -First 1
            $node.name = if ($operation) { "$operation example" } else { 'example' }
            if ($node.Contains('status') -and $node.status -is [Collections.IDictionary] -and $node.status.Contains('message')) { $node.status.message = 'CANARY-content' }
        }
        if ($node.Contains('events')) {
            foreach ($event in @($node.events)) { if ($event) { $event.name = 'example-event' } }
        }
    } elseif ($node -is [Collections.IList]) { foreach ($item in $node) { Convert-Node $item $shift } }
}

$envelopes = @(Get-Content -LiteralPath $Path | Where-Object { $_.Trim() } | ForEach-Object { $_ | ConvertFrom-Json -AsHashtable -Depth 64 })
$minimum = Get-MinimumTimestamp $envelopes
$shift = if ($minimum -eq [long]::MaxValue) { 0 } else { $baseNs - $minimum }
foreach ($envelope in $envelopes) { Convert-Node $envelope $shift }
$lines = @($envelopes | ForEach-Object { $_ | ConvertTo-Json -Depth 64 -Compress })
[IO.File]::WriteAllText($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputPath), ($lines -join "`n") + "`n")
foreach ($kind in $maps.Keys | Sort-Object) { Write-Host "Replaced $($maps[$kind].Count) $kind value(s)." }
Write-Host "Wrote $($lines.Count) envelope(s) to $OutputPath. Review it under the public-safe rules before committing."
