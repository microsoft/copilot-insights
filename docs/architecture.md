# Architecture

Status: reference implementations of the collector/privacy pipeline, local quick start, diagnostic client/forwarder, and private Azure infrastructure. The [analytics application](analytics.md) reads sanitized JSONL locally or the Azure Monitor usage workspace in Azure, and supports [window/project attribution](projects.md), human review, and an [admin MCP API](admin-mcp.md), with explicit local or [Entra-protected modes](production-access.md). Live verification of the Azure query path and production/fleet qualification remain open.

## System boundaries

Copilot Insights observes instrumented agent activity through OpenTelemetry. It does not intercept inference traffic, alter model selection, or replace the user's model-provider subscription.

```mermaid
flowchart LR
    Management["Intune (production plan)"] -. "Managed policy and lifecycle" .-> Editor["VS Code / Copilot"]
    Editor --> Model["Existing model provider"]
    Editor -. "OTLP over loopback" .-> Forwarder["Forwarder: privacy filter, Entra ID token"]
    Management -. "Managed package (not yet implemented)" .-> Forwarder
    Forwarder --> Collector["Central collector: token validation, privacy filter"]
    Collector --> Store["Approved observability storage"]
    Store -->|"Managed identity, read-only"| View
    Collector --> Capture["Sanitized JSONL (local)"]
    Capture --> View["Portal and admin MCP: Entra app roles"]
    Editor -. "Companion: window ID + selected project" .-> Registry["Persisted window registry"]
    Registry --> View
```

The forwarder is the same OpenTelemetry Collector as the central service, running with the [forwarder profile](../collector/config/forwarder.yaml) as the participant. It exists because Copilot's native export can neither authenticate itself with renewable credentials nor filter its own metadata. A successful test of one runtime does not establish that every runtime can use the same configuration.

## Client and forwarder

The initial qualification target is Windows VS Code using the Local harness. A harmless VS Code 1.140.0 / Copilot Chat 0.68.0 task has verified native traces, metrics, and a feedback event through the local collector and portal ([evidence](local-validation.md#native-client-emission-and-restoration)). Agent Host, terminal CLI, remote extension hosts, other versions, and other operating systems qualify independently.

Organization production configuration and package lifecycle are owned by **Microsoft Intune**, using Copilot managed telemetry policy, staged assignments, detection/remediation, and central rollback. The [production plan](intune-deployment.md) distinguishes required implementation from the diagnostic reference; the managed package and production authentication lifecycle are not yet implemented.

[setup-client.ps1](../scripts/setup-client.ps1) is for local development and controlled administrator diagnostics, not employee onboarding. Ordinary installation adds a removable user-settings block. `Install -Local -Temporary` can override existing user OTel preferences for a local test, saves the original bytes, and pairs with [restore-client.ps1](../scripts/restore-client.ps1); restoration refuses concurrent edits. Cohort/ring attributes are configuration labels, not authenticated identity or active-project context.

The current diagnostic forwarder:

- Binds only to `127.0.0.1`, on a non-default port so other local OTLP senders do not reach it by accident.
- Applies the shared allow-list and value validation before anything leaves the device.
- Removes any client-supplied organization label; the central collector assigns it.
- Obtains Entra ID tokens through the participant's Azure CLI sign-in and renews them automatically. Tokens stay inside the forwarder process, out of the editor's settings and environment, tool subprocesses, and logs.
- Has a fixed memory budget, in-memory retry queues only, and no raw telemetry persistence.
- Fails without blocking development work: if it is down, Copilot's export fails in the background.

Loopback is not proof of process identity. Another process running as the same user can send telemetry through the forwarder, and it will carry the participant's token. The privacy pipeline still applies, so this can add bogus records but not extra fields. Treat pilot data accordingly.

**Window-scoped collection.** Copilot's OpenTelemetry settings are application-wide, so every VS Code window exports to the same forwarder. In `projectWindows` mode the [companion-supervised](client-setup.md#companion-managed-collection) slim forwarder adds the `windowgate` processor ([collector/components/windowgate](../collector/components/windowgate), [overlay](../collector/config/windowgate.yaml)) before the allow-list: it passes records only from windows the companion registered with a project, from the registration's start onward, and drops everything else on the device. The companion registers windows over a loopback control API protected by a per-start random token; like the OTLP receiver, this keeps casual local callers out but does not prove process identity, so a same-user process could register a window. The gate decides which windows leave the device; it is not an authorization boundary for the project label it sets.

The Agent Host, which runs chats in current VS Code, serves every window from one process; its records carry the Copilot session id (`gen_ai.conversation.id`) instead of a window id. The companion ties such a session to a project by reading `id` and `cwd` from the session's `workspace.yaml` in Copilot's session state directory, resolving the folder's marker, and registering the session with the gate (with the claiming window's id when the folder is that window's). This relies on a Copilot client file, not a documented VS Code interface, so it fails closed: if the file is missing, moved, or changed, no session registers and the gate drops Agent Host records. The companion opens no other file in the session directory, which holds conversation content, and never sends or logs the folder path.

### Direct export to Azure Monitor

Teams that do not run a central collector can select the [`directAzure` profile](../collector/config/direct-azure.yaml) (`copilotInsights.forwarder.profile`), in which the forwarder exports straight to their own Application Insights resource. The same `base.yaml` privacy pipeline runs first, but the guarantees are weaker, and they are stated here so they are read with the feature:

- **The device is the only filter.** There is no server-side second pass, no authenticated ingress, and no server-assigned organization: the forwarder sets `copilot_insights.organization.id` from `copilotInsights.directAzure.organizationId`, and any project label comes only from the [window gate](#client-and-forwarder).
- **A connection string is a send credential.** Anyone who holds it can send data that looks genuine. The companion keeps it in VS Code SecretStorage and passes it to the forwarder only through its environment; it is never written to settings, files, logs, or the status, which reports only the ingestion host. A new destination, or one changed by a different writer, is announced with the writer and the host.
- **Prefer Entra ingestion or the central collector where that matters.** With `copilotInsights.directAzure.useEntra`, the [`direct-azure-entra.yaml`](../collector/config/direct-azure-entra.yaml) overlay authenticates with the participant's Azure CLI sign-in, so the resource can disable local authentication and a leaked connection string alone cannot send data.
- **Delivery is reported only as far as the exporter knows.** The Azure Monitor exporter sends in the background and counts every record it hands over as sent; items Application Insights rejects inside an accepted batch are not counted anywhere the companion can read, so the [status](client-setup.md#status-and-api) cannot report them. The forwarder keeps no persistent queue, so no record reaches the age (about 48 hours) at which Application Insights refuses it; a persistent queue would have to drop and count older records before sending.

[`scripts/tests/direct-azure.tests.ps1`](../scripts/tests/direct-azure.tests.ps1) runs the profile against a stand-in ingestion endpoint and checks the exported envelopes for canaries; it does not qualify a live Application Insights resource.

## Ingestion protocol

Use OTLP (the OpenTelemetry protocol) over HTTP. Copilot sends JSON by default and the forwarder sends protobuf; the receiver accepts both. The reference collector serves the standard signal paths at its root, so clients are configured with the base URL only (illustratively `https://telemetry.example.org`):

- `/v1/traces`
- `/v1/metrics`
- `/v1/logs`

The example domain is not a live endpoint. If a reverse proxy adds a path prefix, configure path rewriting explicitly and verify each signal. Do not route telemetry through a browser application, interactive login redirect, or HTML error handler.

Ingress must enforce authentication and authorization, TLS, request/decompression limits, rate limits, and valid content types. Backend receiver ports must remain private. Access and diagnostic logs must not contain credentials or request bodies.

## Authentication

An endpoint URL alone provides no client credential. Copilot does not automatically attach a collector-specific token or a browser session. Enabling identity capture adds telemetry attributes; it does not authenticate the connection.

| Option | Capability | Assessment |
|---|---|---|
| Native explicit headers | Copilot supports a `github.copilot.chat.otel.headers` setting and `OTEL_EXPORTER_OTLP_HEADERS` | A static token expires within about an hour, and settings files and environment variables are readable by other local tools. Not used. |
| Local authenticated forwarder | A separate process owns upload authentication and filtering | **Diagnostic reference implemented.** Tokens come from the executing user's Azure CLI sign-in. An approved managed identity/token lifecycle, such as a dedicated broker-backed client, is an Intune production release gate; `SYSTEM` cannot inherit that user sign-in. |
| Network restriction alone | Limits where connections can originate | Does not establish individual sender identity and does not satisfy the authenticated-ingestion requirement |

Supplying a bearer header does not implement OAuth or token refresh. A token obtained once at startup eventually expires. Do not reuse a model-provider token for a different audience or distribute one long-lived secret to every participant.

For an OAuth/OIDC design, validate signature, issuer, intended audience, lifetime, and authorized scopes/roles. Bind allowed organization/storage scope from a server-controlled enrollment mapping, not a request attribute. A valid credential authenticates an uploader, not the truth of its telemetry.

Copilot's documented managed-header behavior differs between Chat and Agent Host. Verify the selected mechanism for each runtime. A setup script or managed settings do not, by themselves, solve authentication; the forwarder does.

## Processing pipeline

Use a version-pinned, approved OpenTelemetry Collector distribution and supported processors/exporters where possible. The conceptual order is:

1. Authenticate and authorize the request at the trusted ingress boundary.
2. Decode OTLP and enforce resource and schema limits.
3. Validate field names and values across resources, scopes, spans, events, links, log bodies, and metrics.
4. Remove prohibited data and attach approved source/schema and authorization-derived context.
5. Batch and enqueue only sanitized records.
6. Export through the selected backend adapter with bounded retries.

The reference configuration implements steps 1 to 5. The `azure` profile validates Entra ID tokens (step 1), and [collector/config/base.yaml](../collector/config/base.yaml) implements steps 2 to 5 for every profile: it drops unapproved spans, metrics, and log events, keeps only allow-listed attributes, replaces string values that are not identifier-like with `redacted`, removes span events, replaces span names with the operation name, clears status messages and log bodies, and overwrites the organization label. [scripts/verify.ps1](../scripts/verify.ps1) checks this with canary values. The processors fail closed: a processing error drops the batch rather than forwarding unfiltered data.

The pipeline does not yet clear span links or metric exemplars, and it does not validate values inside arrays such as `gen_ai.response.finish_reasons`. Check for them before qualifying a client that emits them.

Source-side filtering and server filtering have different guarantees: server filtering protects retained data, while only source-side controls can prevent prohibited fields from leaving the device. The reference implementation runs the same pipeline in both places.

The Collector is a processing service, not the long-term database. Do not archive unrestricted raw payloads for hypothetical future analysis. Disable payload debugging in ingress, authentication components, and the collector.

## Storage

Keep the receiver OTLP-based and the analytics schema explicit so deployments can select an appropriate backend. A backend must meet the approved retention, access, regional hosting, deletion, and cost requirements.

### Azure Monitor reference option

The reference Azure deployment ([infrastructure](infrastructure.md)) uses the Azure Monitor exporter to upload records to a workspace-based Application Insights resource, with durable query storage in its linked Log Analytics workspace. The collector authenticates with a managed identity, local authentication is disabled, and ingestion uses a private endpoint. Clients never receive backend storage credentials.

The upstream exporter documents these mappings; verify them against the pinned release:

| OTel input | Workspace table | Important condition |
|---|---|---|
| `CLIENT`, `PRODUCER`, and `INTERNAL` spans | `AppDependencies` | Selected by span kind, not only the operation name |
| `SERVER` and `CONSUMER` spans | `AppRequests` | These describe emitted spans, not automatically the receiver's HTTP requests |
| Ordinary log records | `AppTraces` | Application Insights calls log records traces; distributed spans use other tables |
| Explicitly marked custom-event logs | `AppEvents` | Requires the exporter option and a supported marker |
| Supported metrics | `AppMetrics` | Validate units, types, cumulative/delta behavior, and histogram translation |

Do not assume a generic histogram preserves buckets or exact percentiles through translation. Verify token attributes, resource tags, and operation/parent correlations using synthetic fixtures. Generative-AI content tables must remain empty for this project's source because content collection is out of scope.

No separate relational database, raw-data object archive, or message broker is required by the initial proposal. Add infrastructure only when measured requirements justify it.

### Queues are not durable analytics storage

An in-memory sending queue can lose data on process failure. A secured persistent queue improves restart recovery but still has finite capacity, retry expiry, and disk-failure risks. Only sanitized data may enter a durable queue.

An OTLP success response is not proof that every item is already stored and queryable downstream. Respect partial-success semantics, track drops and export failures, and use a synthetic end-to-end query probe for ingestion delay. Do not promise exactly-once delivery.

## Query and dashboard boundary

The [local review workspace](analytics.md) is a separate evaluation path: a read-only collector-file projection feeds aggregate views, rule-based findings, and a local review-state volume. It is included in Compose on loopback port 3000; Aspire diagnostics remains on port 18888. It does not query Azure or import private datasets. Local mode is unauthenticated and loopback-only; production mode requires Entra app roles for every report, review, MCP, and registration request ([production access](production-access.md)). Demo examples are generated independently, kept separate from collected records, and are not offered in production.

An authorized backend queries the selected store and returns aggregates. The browser must not receive storage credentials. Enforce organization/cohort authorization server-side; a filter in the UI is not an access boundary.

In the Azure deployment, the same application runs in production mode inside the internal Container Apps environment. It queries the usage Log Analytics workspace with its own managed identity (`Log Analytics Reader`), converts the stored rows back into the records the file adapter reads, and keeps review decisions and window registrations on a private file share. A partial query result fails closed.

Display signal provenance, supported versions/runtimes, time window, last ingestion time, and gaps. Keep operational metrics separate from user activity. Avoid high-cardinality metric labels such as trace IDs, conversation IDs, paths, or free-form text.

See the [data contract](data-contract.md) for counting rules and the [rollout plan](rollout-plan.md) for evidence required before a pilot.

## References

- [Copilot OpenTelemetry monitoring](https://code.visualstudio.com/docs/agents/guides/monitoring-agents)
- [Collector architecture](https://opentelemetry.io/docs/collector/architecture/)
- [Collector resilience](https://opentelemetry.io/docs/collector/resiliency/)
- [Azure Monitor exporter](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/exporter/azuremonitorexporter)
- [Application Insights telemetry model](https://learn.microsoft.com/en-us/azure/azure-monitor/app/data-model-complete)
