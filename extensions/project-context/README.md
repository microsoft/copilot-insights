# Copilot Insights Project Context

A small VS Code companion for the [Copilot Insights service](../../README.md). It lets you select the project for each window from the status bar, stores the choice in the first workspace folder's `.copilot-insights/project.json`, and registers `vscode.env.sessionId` with that project. Missing configuration stays **Unattributed**. It does not emit fake Copilot events or change native OTel resource settings.

When you turn it on (`copilotInsights.collection.enabled`), it can also [manage collection](../../docs/client-setup.md#companion-managed-collection): fill Copilot's unset OpenTelemetry settings, supervise a local forwarder that filters metadata before anything leaves the device, optionally collect only from project windows, and report its status to other extensions through a versioned API. It is off by default.

## Install

Install the VSIX attached to each [release](https://github.com/microsoft/copilot-insights/releases) (`code --install-extension copilot-insights-project-<version>.vsix`) after checking its `.sha256` file; see [installing the companion](../../docs/client-setup.md#install-the-companion). Republish it unchanged in a private marketplace. `./scripts/package-companion.ps1` builds the same package from a checkout.

## Develop

For local development, start the service, compile the companion, and launch a disposable folder with:

```powershell
$extensionPath = (Resolve-Path ./extensions/project-context).Path
npm --prefix $extensionPath ci --ignore-scripts
npm --prefix $extensionPath run compile
code --new-window --extensionDevelopmentPath $extensionPath '<disposable-folder>'
```

Without a host Node.js installation, compile with the container command in the [README walkthrough](../../README.md#2-enable-logging-and-do-a-small-vs-codecopilot-task) instead.

Click **Insights: select project** in the status bar, or run **Copilot Insights: Select Project**, and enter a project ID such as `contoso.alpha`. The first selection applies immediately and then prompts for a reload so the window's session starts under the project; reload after changing or clearing it, and close/reopen the window if its native session ID is reused. Multiple chats inherit their window's project, while distinct workspaces/windows can select different projects.

Other tools can set the project by writing `.copilot-insights/project.json`; the companion watches that file. See [project attribution](../../docs/projects.md), [production publisher configuration](../../docs/production-access.md), and [the Intune rollout plan](../../docs/intune-deployment.md). Production publication uses the built-in Microsoft authentication provider and requires `Insights.Publisher`, not administrator access.

## Validation

`npm test` compiles the TypeScript sources and runs isolated unit tests with a mocked VS Code API, including the collection lifecycle, forwarder supervision (with a fake process), window registration, status, and the API. The optional `out/test/native-smoke.js` runner (from `src/test/native-smoke.ts`) is for maintainers using VS Code's extension test host in a **trusted disposable** `copilot-insights-native-*` folder. It requires `hello.txt`, an explicit `native-validation.json` approval (`{"allowReadOnlyCopilotTasks":true,"chats":1}` or `2`), a selected sample project, native Local Copilot sign-in, and reversible local OTLP setup. It performs real read-only Copilot chats and records a result in that disposable folder; it never posts synthetic OTLP. Normal trust/sign-in/tool approvals still apply. Unit tests are not a native-emission claim.
