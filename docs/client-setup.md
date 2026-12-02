# Client setup

**Organization deployment is administrator-managed through Microsoft Intune.** Employees do not clone this repository, run setup or startup scripts, choose telemetry endpoints, or handle tokens. Endpoint administrators own assignment, configuration, updates, health, and removal under the [Intune production plan](intune-deployment.md).

**Current status:** that plan is not yet a released Intune package. One native Windows Local Copilot test has passed [local verification](local-validation.md#native-client-emission-and-restoration); production authentication, managed startup, privacy qualification, Azure delivery, and shared analytics remain release gates. Do not enroll real-user workloads until they pass.

Just exploring? Use the [local demo](../README.md#try-it-on-your-machine), which needs no Azure setup. Its optional native-client exercise uses a disposable project, not an organization rollout.

## Managed onboarding

1. Your administrator confirms that the Windows device is enrolled in Intune and assigned to the approved deployment ring. They supply a collection notice, approved network requirements, and a support contact.
2. Intune installs the qualified client package and applies the approved Copilot managed telemetry policy. The forwarder filters metadata on the device before authenticating uploads to the private collector.
3. Save your work and reload the designated VS Code window when the rollout notice or editor requests it. Use only the qualified runtime; Local, Agent Host, terminal CLI, and remote windows do not have interchangeable telemetry paths.
4. If support requests a validation task, use a harmless disposable sample. Support verifies native provenance and stored-data delivery; an enabled setting or healthy process alone does not prove success.

You should not need Docker, Azure CLI, repository files, collector configuration, or a daily startup command for this managed flow. The production package must implement its approved enrollment and token lifecycle before deployment; do not paste a token into settings or a support message.

## Day to day

- Use Copilot normally within the approved collection scope. Inference requests and model selection are separate from the telemetry forwarder.
- Updates, startup after sign-in/reboot, and safe health remediation are managed centrally. A telemetry failure must not block development.
- Request a pause, opt-out, or removal through the support process in your collection notice. Administrators change Intune assignments/policy and remove only deployment-owned components.
- Existing disabled telemetry and applicable policy restrictions must be respected. Do not delete settings, remove policy, or change environment variables to bypass them.
- Removing the client does not remove already-collected records. Ask the service owner about retention and deletion.

## What is collected

The intended data is usage metadata: operation/tool names, models, token counts, timings, error categories, supported feedback, and approved group labels. Content and identity capture remain off in the planned baseline. The filters exclude known content, identity, repository, and path fields, but still have [validation gaps](architecture.md#processing-pipeline). This preview is not a universal sensitive-data filter or an individual productivity score.

The [portal](analytics.md) composes span-based aggregates and human-review signals. Its decisions are not Copilot thumbs-up/down events. [Entra admin protection](production-access.md) is implemented separately from ingestion authentication. The Azure template can host the portal against the usage workspace; that cloud path and live production qualification remain unverified.

The [project companion](projects.md) sets the window's project from the status bar, stores it in `.copilot-insights/project.json`, and registers the native window ID. Select the project before Copilot work; the first selection applies immediately and prompts for a reload, and later changes require a reload. All chats in a window inherit its project. Missing configuration stays unattributed. In production, Intune installs/configures the companion and administrators assign `Insights.Publisher`; users need no admin analytics role merely to contribute context.

## Companion-managed collection

The [project companion](../extensions/project-context) can manage collection itself, for people who install only an extension and organizations without device management. It does what `setup-client.ps1` does, without a script, and is **off by default**: with no new settings it writes no Copilot setting and starts no forwarder.

### Install the companion

Each [release](https://github.com/microsoft/copilot-insights/releases) attaches `copilot-insights-project-<version>.vsix` with a `.sha256` file and an SBOM, and the release workflow can publish the same file to the Visual Studio Marketplace as `copilot-insights.copilot-insights-project`. Verify the checksum, then install it with **Extensions: Install from VSIX…** or `code --install-extension copilot-insights-project-<version>.vsix`. Organizations that run a private marketplace should republish the VSIX **byte for byte**: a rebuilt or re-signed package changes its checksum and can change its extension ID, which other extensions use to find the [API](#status-and-api).

The VSIX contains the collector profiles under `forwarder/config/`, and the forwarder checksums for its release are compiled into it, so a companion and the forwarder it starts always match. The forwarder binaries (`otelcol-ci-<target>`) are attached to the same release; the companion downloads the one for its platform on first use.

| Setting (machine scope) | Default | Purpose |
|---|---|---|
| `copilotInsights.collection.enabled` | `false` | Turn collection on |
| `copilotInsights.collection.optOut` | `false` | Turn collection off on this machine; always wins over `enabled` |
| `copilotInsights.collection.scope` | `"allWindows"` | `"projectWindows"` collects only from windows with a project marker ([below](#window-scoped-collection)) |
| `copilotInsights.forwarder.port` | `4319` | Loopback port Copilot exports to |
| `copilotInsights.forwarder.profile` | `"upstream"` | Destination profile: `upstream` forwards to a central collector; `directAzure` exports to your own Application Insights ([trust trade-off](architecture.md#direct-export-to-azure-monitor)) |
| `copilotInsights.forwarder.upstreamEndpoint` | `""` | HTTPS central collector endpoint (`upstream`) |
| `copilotInsights.forwarder.upstreamScope` | `""` | Entra token scope for that collector, as for `setup-client.ps1 -Scope` |
| `copilotInsights.directAzure.organizationId` | `""` | Organization ID set on every record (`directAzure`) |
| `copilotInsights.directAzure.useEntra` | `false` | Authenticate `directAzure` ingestion with the Azure CLI sign-in |
| `copilotInsights.agentNames.hashKey` | `""` | Key for [custom agent name pseudonyms](data-contract.md#reference-allow-lists); without it custom names are dropped |
| `copilotInsights.forwarder.downloadBaseUrl` | the project's GitHub releases | Mirror for the forwarder binary (HTTPS, or HTTP on loopback) |
| `copilotInsights.forwarder.executablePath` | `""` | A forwarder binary an administrator deployed; nothing is downloaded |

Machine settings are read from user scope only, so a workspace cannot change them. A policy or managed value for `enabled` or `optOut` is recognised and reported.

For `directAzure`, run **Copilot Insights: Set Application Insights Connection String**. The connection string is kept in VS Code SecretStorage, never in settings, and reaches only the forwarder's environment; **Clear Application Insights Connection String** removes it. The commands do not change `copilotInsights.forwarder.profile`. Another extension can select the profile and set the connection string through the [API](#status-and-api) (`setDestination`); you are told the writer and the ingestion host the first time and whenever a different writer or host replaces it.

When collection is enabled, VS Code telemetry is on, and a destination is configured, the companion:

- **Fills only unset settings.** It writes `github.copilot.chat.otel.enabled`, `exporterType = "otlp-http"`, `otlpEndpoint = http://127.0.0.1:<port>`, and `captureContent`/`captureIdentity = false` at user scope only when each is unset, and records each value it wrote. If you turned content or identity capture on, it leaves that and reports it; the allow-list still strips those fields.
- **Never overwrites your setup.** Another endpoint, a non-OTLP exporter, `otlp-grpc`, an explicit `enabled: false`, or `COPILOT_OTEL_*`/`OTEL_EXPORTER_OTLP_*` variables in the window's environment are a conflict: it writes nothing. The variables Copilot Chat itself sets in the extension host it shares with other extensions (its endpoint, and the file exporter pointed at the null device) are not a conflict. An environment conflict stops only that window, never the user settings other windows use.
- **Undoes only what it wrote.** Disabling, opting out, a policy turning collection off, or turning VS Code telemetry off removes a key only if it still holds the value the companion wrote; a value you changed is yours. A value it wrote follows a changed setting, such as a new forwarder port, and it asks you to reload.
- **Supervises one forwarder per machine.** The first window that finds no healthy forwarder on `127.0.0.1:13134` takes a lock in its global storage and starts the forwarder (`base.yaml` plus the profile) as a child process; other windows use it. When the leading window closes, another takes over within 30 seconds. A forwarder that is down never blocks the editor. The forwarder binary is downloaded on first use and verified against SHA-256 values compiled into the companion, never fetched from the server that serves the binary; a binary in `executablePath` is the administrator's responsibility and is not verified.

Copilot reads its OpenTelemetry settings when it starts, so reload VS Code windows after the companion first turns collection on. `setup-client.ps1` refuses to install while `copilotInsights.collection.enabled` is on, and its `Status` reports the companion, so the two never manage the same settings.

### Window-scoped collection

Copilot exports every window on the machine to one endpoint. With `copilotInsights.collection.scope` set to `"projectWindows"` (default `"allWindows"`, today's behaviour), the companion starts the forwarder with the [`windowgate.yaml`](../collector/config/windowgate.yaml) overlay, and only work done in project windows leaves the device:

- Each window whose first folder has a [project marker](projects.md#set-the-project-from-another-tool), including `unspecified`, registers `{ project, startTime }` with the gate on `127.0.0.1:4320` every 30 seconds and when the marker changes; clearing the marker or closing the window unregisters it. `startTime` is the window's start if the marker existed when it opened, otherwise the moment the companion first saw the marker.
- Records from a registered window that start at or after `startTime` pass, and the gate sets `copilot_insights.project.id` (none for `unspecified`). Earlier records, records without a timestamp, and records from windows without a project are dropped.
- Records from a window that has not registered yet are held for up to 30 seconds (8 MiB per signal), then released or dropped. Spans without a `session.id` take it from another span of the same trace that has one; metrics without one are dropped.
- The gate counts held, released, and dropped records in the forwarder's internal metric `otelcol_windowgate_records` and in `GET /v1/status`.

Window-scoped collection needs the slim forwarder (`otelcol-ci`); `otelcol-contrib` and `setup-client.ps1` do not include the gate. A window that finds a forwarder another process started (for example one from `setup-client.ps1`, or one left running by a crashed window) uses it only after the gate answers on its control API with the leader's token; otherwise it writes no Copilot setting, removes the ones it wrote, and reports `conflict` (`forwarder-ungated`), so a forwarder without the gate never receives every window's activity on the companion's behalf. Cumulative metrics registered under a project still include counts from before its start; see [what the portal counts](projects.md#what-the-portal-counts).

### Status and API

**Copilot Insights: Show Collection Status** shows this window's state. The companion computes it every 30 seconds, first match wins:

| State | When |
|---|---|
| `policy-off` | A policy or managed value sets `collection.enabled = false` or `optOut = true` |
| `opted-out` | `optOut` is true |
| `disabled` | `enabled` is false (`reason` `setting`), VS Code telemetry is off (`telemetry-off`), no destination is configured (`no-destination`), or Copilot has not registered its settings yet, as before sign-in in a fresh profile (`copilot-not-ready`; retried when settings or extensions change) |
| `conflict` | A setup the companion must not overwrite (`reason` `endpoint`, `exporter`, `protocol`, `explicit-off`, `environment`) in either settings section, or, in `projectWindows` mode, a running forwarder whose window gate cannot be confirmed (`forwarder-ungated`) |
| `unsupported-harness` | The Copilot build exports in a way the companion does not manage, or, in `projectWindows` mode with the Agent Host in use, Copilot's session state cannot be read (`session-state`) |
| `restart-required` | The companion wrote Agent Host settings, which the Agent Host reads only when VS Code starts, and no Agent Host record has reached the gate since. Without the gate (`allWindows`), an extension host started after the write counts as the restart, so a window reload can clear it early |
| `forwarder-down` | No healthy forwarder for more than 60 seconds |
| `export-failing` | The forwarder's export failures grew over the last 5 minutes while nothing was sent |
| `active` | Otherwise (`reason` `capture-on` when you turned content or identity capture on) |

The companion-supervised forwarder adds the [`telemetry.yaml`](../collector/config/telemetry.yaml) overlay, which serves the Collector's own metrics on `127.0.0.1:4321` so the companion can read `otelcol_exporter_sent_*` and `otelcol_exporter_send_failed_*`. When collection is on, each window also sends the [heartbeat](data-contract.md#reference-allow-lists) through the forwarder.

Other extensions get a versioned API from `vscode.extensions.getExtension(<companion id>)?.activate()`:

```ts
interface CopilotInsightsApi {
  readonly apiVersion: 1;
  getStatus(): { state: string; reason?: string; projectWindow: boolean; companionVersion: string; destination?: string; lastExportAt?: number;
    dropped?: { held: number; gated: number; exportFailed: number } };
  onDidChangeStatus(listener: () => unknown): { dispose(): unknown };
  setCollection(change: { enabled?: boolean | null; optOut?: boolean | null }, writer: string): Promise<'applied' | 'policy' | 'user-set'>;
  setDestination(destination: { profile: 'directAzure'; connectionString: string | null }, writer: string): Promise<'applied' | 'policy' | 'user-set'>;
}
```

`setCollection` writes `copilotInsights.collection.enabled`/`optOut` at user scope and records `writer` (an identifier such as the calling extension's ID). Passing `null` clears a value, but only one the same writer set. A value the user set directly is left alone and returns `user-set`, a policy or managed value returns `policy`, and a later change by the user makes the value the user's. A tool that carries its own opt-out over to the companion therefore undoes only what it wrote.

`setDestination` selects the `directAzure` profile under the same rules and, when that is accepted, stores the connection string in SecretStorage; a profile the user or a policy chose is left alone and nothing is stored. `connectionString: null` releases the profile and the connection string, again only for the writer that set them. A malformed connection string throws. The writer and ingestion host are announced as described above.

## Local development and administrator diagnostics

Manual scripts are for **opt-in local tests or controlled administrator diagnostics only**, not employee onboarding. Run them from the repository using PowerShell 7.2+.

For a short local test, deploy first and follow the [full baseline/action/observe walkthrough](../README.md#optional-connect-vs-code):

```powershell
./scripts/setup-client.ps1 Install -Local -Temporary
./scripts/setup-client.ps1 Status
```

After observing the native task, restore settings **even if the test fails**, then close or reload the test window:

```powershell
./scripts/restore-client.ps1
```

Temporary setup can replace existing user OTel preferences, but never a managed Copilot Insights installation, disabled VS Code telemetry, or conflicting policy/routing overrides. It temporarily serializes the settings object and removes existing exporter-specific preferences, including headers. It saves the original bytes in a sensitive full-settings snapshot outside the repository, under `%LOCALAPPDATA%\CopilotInsights` by default. Restoration preserves the original comments, formatting, encoding, and values byte for byte, then deletes the snapshot.

Do not edit user settings during the test. Restore checks the file hash and refuses to overwrite concurrent edits; retain the local snapshot, save/reconcile those edits locally, then retry and reapply them after restoration. Never publish the snapshot. `-SettingsPath` and `-InstallRoot` support a designated test profile; keep the install root outside source control. Both scripts support `-WhatIf`.

The non-temporary diagnostic setup still supports `Install`, `Start`, `Stop`, `Status`, and `Uninstall`. Its remote mode requires the administrator's approved endpoint/scope and an existing Azure CLI sign-in, and still needs manual startup. Use `setup-client.ps1 Uninstall` to remove that ordinary marked-block installation; `restore-client.ps1` is specifically for `Install -Local -Temporary`. Neither is an implemented Intune installer or fleet removal path.

## Troubleshooting

| Symptom | Next step |
|---|---|
| Managed package is missing or unhealthy | Contact endpoint support with device deployment status; administrators check Intune detection/remediation, not an employee-run setup command |
| Authentication or HTTP `401` errors | Send the error code to support; identity owners verify enrollment, token lifecycle, issuer/audience and authorization |
| VS Code telemetry is off, or policy/environment conflicts are reported | Leave restrictions in place; support checks effective values using Developer: Policy Diagnostics |
| Connection or DNS errors | Use the approved network; service owners check private connectivity and DNS |
| Local test has no new portal activity | Select My VS Code organization, refresh, and check the test window's Local harness/reload, native service version, and collector health; Demo organization never receives editor activity, and fixture success is not native proof |
| Restore reports concurrent settings edits | Keep the private snapshot and reconcile edits locally; there is deliberately no force-overwrite option |

Share reviewed error codes and non-sensitive status only, not access tokens, settings backups, raw telemetry, or full diagnostic logs.
