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

Each [release](https://github.com/microsoft/copilot-insights/releases) attaches `copilot-insights-project-<version>.vsix` with a `.sha256` file and an SBOM, and the release workflow can publish the same file to the Visual Studio Marketplace as `copilot-insights.copilot-insights-project`. Verify the checksum, then install it with **Extensions: Install from VSIX…** or `code --install-extension copilot-insights-project-<version>.vsix`. If you redistribute it, keep the VSIX **byte for byte**: a rebuilt or re-signed package changes its checksum and can change its extension ID, which other extensions use to find the [API](#status-and-api).

The VSIX contains the collector profiles under `forwarder/config/`, and the forwarder checksums for its release are compiled into it, so a companion and the forwarder it starts always match. The forwarder binaries (`otelcol-ci-<target>`) are attached to the same release; the companion downloads the one for its platform on first use.

| Setting (machine scope) | Default | Purpose |
|---|---|---|
| `copilotInsights.collection.enabled` | `false` | Turn collection on |
| `copilotInsights.collection.optOut` | `false` | Turn collection off on this machine; always wins over `enabled` |
| `copilotInsights.collection.scope` | `"allWindows"` | `"projectWindows"` collects only from windows and Copilot sessions working in a folder with a project marker ([below](#window-scoped-collection)) |
| `copilotInsights.sessions.stateDirectory` | `""` | Copilot's session state directory, read in `projectWindows` mode; empty means `~/.copilot/session-state` |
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

For `directAzure`, run **Copilot Insights: Set Application Insights Connection String**. The connection string is kept in VS Code SecretStorage, never in settings, and reaches only the forwarder's environment; **Clear Application Insights Connection String** removes it. The commands do not change `copilotInsights.forwarder.profile`. Another extension can select the profile and set the organization and connection string through the [API](#status-and-api) (`setDestination`); you are told the writer and the ingestion host the first time and whenever a different writer or host replaces it.

When collection is enabled, VS Code telemetry is on, and a destination is configured, the companion:

- **Fills only unset settings.** It writes `github.copilot.chat.otel.enabled`, `exporterType = "otlp-http"`, `otlpEndpoint = http://127.0.0.1:<port>`, and `captureContent`/`captureIdentity = false` at user scope only when each is unset, and records each value it wrote. If you turned content or identity capture on, it leaves that and reports it; the allow-list still strips those fields.
- **Manages the Agent Host too.** Current VS Code runs chats in the Agent Host, which ignores `github.copilot.chat.otel.*` and exports only through `chat.agentHost.otel.*`. When that section exists, the companion manages it with the same rules, records it separately, and asks you once to quit and reopen VS Code, because the Agent Host reads it only at start; the status is `restart-required` until then. A key VS Code does not let users write, such as a policy-only `captureIdentity`, is skipped and reported (`setting-skipped`, with the key names in `skippedSettings`); the allow-list strips identity fields regardless.
- **Waits for Copilot.** In a fresh profile Copilot registers its settings only after sign-in. Until then the status is `disabled` (`copilot-not-ready`), not a conflict, and the companion tries again when settings or extensions change.
- **Starts the forwarder first.** The forwarder is started, or confirmed, before any endpoint is written. Records Copilot exports before the companion activates in a window, for example in the first seconds after VS Code starts, can fail to send and are lost; nothing else is.
- **Never overwrites your setup.** Another endpoint, a non-OTLP exporter, `otlp-grpc`, an explicit `enabled: false`, or `COPILOT_OTEL_*`/`OTEL_EXPORTER_OTLP_*` variables in the window's environment are a conflict: it writes nothing. The variables Copilot Chat itself sets in the extension host it shares with other extensions (its endpoint, and the file exporter pointed at the null device) are not a conflict. An environment conflict stops only that window, never the user settings other windows use.
- **Undoes only what it wrote.** Disabling, opting out, a policy turning collection off, or turning VS Code telemetry off removes a key only if it still holds the value the companion wrote; a value you changed is yours. A value it wrote follows a changed setting, such as a new forwarder port, and it asks you to reload.
- **Supervises one forwarder per machine.** The first window that finds no healthy forwarder on `127.0.0.1:13134` takes a lock in its global storage and starts the forwarder (`base.yaml` plus the profile) as a child process; other windows use it. When the leading window closes, another takes over within 30 seconds. A forwarder that is down never blocks the editor. The forwarder binary is downloaded on first use and verified against SHA-256 values compiled into the companion, never fetched from the server that serves the binary; a binary in `executablePath` is the administrator's responsibility and is not verified.

Copilot reads its OpenTelemetry settings when it starts, so reload VS Code windows after the companion first turns collection on. `setup-client.ps1` refuses to install while `copilotInsights.collection.enabled` is on, and its `Status` reports the companion, so the two never manage the same settings.

### Window-scoped collection

Copilot exports every window on the machine to one endpoint. With `copilotInsights.collection.scope` set to `"projectWindows"` (default `"allWindows"`, today's behaviour), the companion starts the forwarder with the [`windowgate.yaml`](../collector/config/windowgate.yaml) overlay, and only work done in folders with a project leaves the device. Records arrive by two paths, and the gate handles both:

| Path | Source | Identifier on the record |
|---|---|---|
| Window | Copilot Chat in each window's extension host (Local harness; older VS Code) | Resource `session.id` = the window's `vscode.env.sessionId` |
| Session | The Agent Host, one process serving every window (current VS Code) | `gen_ai.conversation.id` = the Copilot session id on spans and log records; no window id and no folder |

**Window path.**

- Each window whose first folder has a [project marker](projects.md#set-the-project-from-another-tool), including `unspecified`, registers `{ project, startTime }` with the gate on `127.0.0.1:4320` every 30 seconds and when the marker changes; clearing the marker or closing the window unregisters it. `startTime` is the window's start if the marker existed when it opened, otherwise the moment the companion first saw the marker.
- Records from a registered window that start at or after `startTime` pass, and the gate sets `copilot_insights.project.id` (none for `unspecified`). Earlier records, records without a timestamp, and records from windows without a project are dropped.
- Records from a window that has not registered yet are held for up to 30 seconds (8 MiB per signal), then released or dropped. Spans without a `session.id` take it from another span of the same trace that has one; metrics without one are dropped.

**Session path.** When the Agent Host starts a Copilot session it writes `<state directory>/<session id>/workspace.yaml`, whose `id` is the spans' `gen_ai.conversation.id` and whose `cwd` is the folder the session works in. In `projectWindows` mode each window's companion watches that directory (and rescans it every 30 seconds) and:

- reads only `workspace.yaml`, and from it only the top-level `id` and `cwd` lines (files over 64 KiB are skipped); it opens no other file in the session directory, which holds conversation content, never writes there, and never logs or sends `cwd`;
- resolves the project from the nearest marker in `cwd` or its ancestors, or, for a git worktree, in the main worktree, since the git-ignored marker does not travel to worktrees; a session whose folder has no project is not registered;
- claims the session if `cwd` is inside its first workspace folder and registers it with its window id, so its records carry that `session.id` like the window path; a session no window claims within 10 seconds (for example one started from a separate agents window) is registered by the leading window without a window id. The first claim wins;
- fixes the session's project and start (the session's start if the marker already existed, otherwise when the companion first saw it) for the session's lifetime, renews the registration while the session is active, and unregisters it when its directory goes away; registrations expire after 24 hours without activity.

The session state is a Copilot client file, not a documented VS Code interface. If it is missing, moves, or changes format, no session registers and the gate drops Agent Host records: coverage is lost, never data leaked, and the status reports `unsupported-harness` (`session-state`).

**Both paths.** Records with neither id take one from another record of the same trace; a trace that names two different windows or sessions is ambiguous, and its records without an id of their own are dropped; records with no id at all, such as Agent Host timing spans, are held and then dropped. The gate counts held, released, and dropped records, by path, in the forwarder's internal metric `otelcol_windowgate_records` and in `GET /v1/status`.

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
| `export-failing` | The forwarder's export failures grew over the last 5 minutes while nothing was sent. With `directAzure`, the Azure Monitor exporter sends in the background and counts every record it hands over as sent, including items Application Insights rejects inside an accepted batch; it exposes no count of those, so neither this state nor `dropped.exportFailed` can see them |
| `active` | Otherwise (`reason` `capture-on` when you turned content or identity capture on, or `setting-skipped` when an Agent Host key could not be written; `skippedSettings` names the keys) |

The companion-supervised forwarder adds the [`telemetry.yaml`](../collector/config/telemetry.yaml) overlay, which serves the Collector's own metrics on `127.0.0.1:4321` so the companion can read `otelcol_exporter_sent_*` and `otelcol_exporter_send_failed_*`. When collection is on, each window also sends the [heartbeat](data-contract.md#reference-allow-lists) through the forwarder.

Other extensions get a versioned API from `vscode.extensions.getExtension(<companion id>)?.activate()`:

```ts
interface CopilotInsightsApi {
  readonly apiVersion: 1;
  readonly capabilities: readonly string[];
  getStatus(): { state: string; reason?: string; projectWindow: boolean; companionVersion: string; destination?: string; lastExportAt?: number;
    dropped?: { held: number; gated: number; exportFailed: number }; skippedSettings?: string[];
    lastRequestIssue?: { writer?: string; result: 'unsupported' | 'invalid'; fields: string[]; at: number } };
  onDidChangeStatus(listener: () => unknown): { dispose(): unknown };
  setCollection(change: { enabled?: boolean | null; optOut?: boolean | null; scope?: 'projectWindows' | 'allWindows' | null }, writer: string): Promise<SetResult>;
  setDestination(destination: { profile: 'directAzure'; connectionString: string | null; organizationId?: string }, writer: string): Promise<SetResult>;
}
type SetResult = 'applied' | 'policy' | 'user-set' | 'unsupported' | 'invalid';
```

**Versioning.** `capabilities` lists what this build supports: `collection.enabled`, `collection.optOut`, `collection.scope`, `destination.directAzure`, `destination.organizationId`, `sessions`, `status.restart-required`, and `status.lastRequestIssue`. Check a capability before relying on it, for example refuse to turn collection on when `collection.scope` is missing and you need project windows only. Additions add capabilities; only a breaking change raises `apiVersion`.

**Requests the companion does not understand.** Neither setter throws for an unknown field, an unsupported value, or a writer that is not an identifier. It writes nothing and returns `unsupported` (an unknown field or value) or `invalid` (a malformed value or writer), never `applied` for something it ignored. The status then carries `lastRequestIssue` with the writer and the field names, never values; the **Copilot Insights** output channel logs the same, and `onDidChangeStatus` fires. The writer's next accepted request clears it.

**Consent.** Collection runs only when every one of these allows it, and the status reports the first that stops it: a policy or managed value (`policy-off`), `collection.optOut` whoever set it (`opted-out`), `collection.enabled` (`disabled`, `setting`), and VS Code telemetry at `all` (`disabled`, `telemetry-off`; the `error`, `crash`, and `off` levels stop collection, as `vscode.env.isTelemetryEnabled` reports). The API changes only `optOut`, `enabled`, and `scope`; it cannot override a policy or VS Code's telemetry level. An extension that has its own opt-out carries it over through `setCollection({ optOut: true }, writer)`.

`setCollection` writes `copilotInsights.collection.enabled`/`optOut`/`scope` at user scope and records `writer` (an identifier such as the calling extension's ID). Passing `null` clears a value, but only one the same writer set. A value the user set directly is left alone and returns `user-set`, a policy or managed value returns `policy`, and a later change by the user makes the value the user's. A tool that carries its own opt-out over to the companion therefore undoes only what it wrote.

`setDestination` selects the `directAzure` profile and, if given, `copilotInsights.directAzure.organizationId` under the same rules, and stores the connection string in SecretStorage only when both were accepted; a profile or organization the user or a policy chose is left alone and nothing is stored. `connectionString: null` releases the profile, the organization, and the connection string, again only what the writer set. A malformed connection string or organization ID returns `invalid` and nothing is written. The writer and ingestion host are announced as described above.

**Scope is the caller's responsibility.** The default scope stays `allWindows`, and `setCollection({ enabled: true })` does not check it. An extension that must collect only project windows integrates in this order, and stops at the first call that does not return `applied`:

1. `setCollection({ optOut: null }, writer)`, to release an opt-out it carried over earlier;
2. `setDestination({ profile: 'directAzure', connectionString, organizationId }, writer)`;
3. `setCollection({ scope: 'projectWindows' }, writer)`;
4. `setCollection({ enabled: true }, writer)`.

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

When the script pins a new Collector version, repeat your original `Install` command with the approved endpoint and scope. Setup prepares the new binary before stopping the previous forwarder, then starts the new version. Run `Status` to check it. You can still use `Stop` or `Uninstall` before upgrading.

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
