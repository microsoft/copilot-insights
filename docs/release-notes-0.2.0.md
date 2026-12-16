# copilot-insights 0.2.0 (preview)

**Status:** early preview for evaluation, published as a GitHub pre-release.
Not a production-qualified release. Distribution is GitHub-only; the Visual
Studio Marketplace job in the release workflow stays off.

The release is cut from `main` by pushing the tag `v0.2.0`, which runs
[`release.yml`](../.github/workflows/release.yml). The tag matches the
companion version in
[`extensions/project-context/package.json`](../extensions/project-context/package.json)
(`0.2.0`), as the workflow requires.

## What is new since 0.1.0

The first release that ships the project companion and a desktop forwarder
([#33](https://github.com/microsoft/copilot-insights/pull/33)). Everything new
is off by default; with no new settings the companion behaves as in 0.1.0.

- **Companion-managed collection.** The companion can turn Copilot's
  OpenTelemetry export on and off, write only unset settings and remove only
  what it wrote, and start and supervise a local forwarder. It manages both
  `github.copilot.chat.otel.*` and the Agent Host's `chat.agentHost.otel.*`.
  See [client setup](client-setup.md).
- **Desktop forwarder.** A slim OpenTelemetry Collector build (`otelcol-ci`)
  with the components the profiles need, downloaded on first use and verified
  against SHA-256 values compiled into the companion.
- **Project-scoped collection** (`collection.scope = projectWindows`). The
  forwarder keeps records only from VS Code windows, and Agent Host Copilot
  sessions, that work in a folder with a project marker, and drops the rest on
  the device.
- **Project markers from other tools.** `.copilot-insights/project.json` with
  `source` and `priority`, and a reserved `unspecified` value. See
  [projects](projects.md).
- **Keyed pseudonyms for custom agent names**, and hook spans without input or
  output. See [data contract](data-contract.md).
- **Direct Azure Monitor export profile**, as an alternative to the central
  collector.
- **Status API and heartbeat** for other extensions: status, capabilities, and
  `setCollection` / `setDestination` with writer and policy rules.
- **Replay fixtures and canaries**, including an Agent Host fixture.

## Release assets

Attached by the workflow, each with a `.sha256` file:

| Asset | Use |
|---|---|
| `copilot-insights-project-0.2.0.vsix` | The companion. Install with `code --install-extension` or **Extensions: Install from VSIX…**; redistribute byte for byte |
| `otelcol-ci-<target>` | Forwarder for `win32-x64`, `win32-arm64`, `darwin-x64`, `darwin-arm64`, `linux-x64`; the companion downloads its own |
| `copilot-insights-desktop.sbom.spdx.json` | SBOM for the companion and forwarders |
| `ghcr.io/microsoft/copilot-insights:0.2.0` | Container image for the collector, portal, and admin MCP |

## Known limitations

- **Forwarder binaries are not code-signed.** Windows Authenticode signing and
  macOS notarization are not in the workflow yet. The companion still verifies
  every download against its compiled-in checksums, but endpoint protection may
  block an unsigned binary. Signing is required before a stable release.
- **Not on the Marketplace.** Install the VSIX from the release.
- **Qualification is partial.** Native multi-window checks, a native Copilot
  harness recording, live Application Insights delivery, and macOS and Linux
  forwarders remain open; see [project status](../README.md#project-status)
  and [local validation](local-validation.md).
- **Not yet in this release:** an identity map for agents and tools that
  extensions contribute, which the Copilot harness names by hash.

## Release checklist

1. A maintainer approves this pull request.
2. The release workflow runs green on a fork with the same tag.
3. After merge, a maintainer tags the merge commit:
   `git tag -a v0.2.0 -m "copilot-insights 0.2.0 (preview)" <commit>` and
   `git push origin v0.2.0`.
4. The pre-release has every asset above; the VSIX installs, and the companion
   downloads and verifies the forwarder on first use.
