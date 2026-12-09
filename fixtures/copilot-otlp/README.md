# Conformance fixtures

Recorded or synthetic Copilot OpenTelemetry exports that are replayed through the privacy pipeline in CI. They catch
silent coverage loss and privacy regressions when Copilot's schema changes between versions.

| File | Content |
|---|---|
| `<client>-<version>-<harness>.jsonl` | One OTLP/JSON envelope (`resourceSpans`, `resourceMetrics`, or `resourceLogs`) per line, as the Collector `file` exporter writes it |
| `<client>-<version>-<harness>.expect.json` | Named expectations: which records are kept, attribute values that must be present, attributes that must be absent, and text that must never reach the output |

`synthetic-0.0.0-local` is hand-written in the Local harness shape, and `agenthost-1.0.0-copilot` in the shape the Agent Host (Copilot harness) produced on VS Code 1.148. Neither is a recording, and neither makes a claim about what a real client emits.

## Replay

```powershell
./scripts/replay-fixtures.ps1 -Expectation local
```

The script gives each run fresh trace, span, and session IDs, moves timestamps to the current time, tags the records
with `copilot_insights.config.version = replay-<run>-<fixture>`, posts them to the collector, and compares the output files with
the expectation. `./scripts/tests/fixture-contract.tests.ps1` checks the fixture layout and the replay and sanitizer
logic offline.

Expectation values can use placeholders: `{organization}` (the `-ExpectedOrganizationId`), `{session:<id>}` and `{conversation:<id>}` (a window id or Copilot session id as rewritten for this run; `session.id`, `gen_ai.conversation.id`, and feedback `conversation_id` values get a per-run suffix), and `{agentHash:<name>}` (the keyed agent-name hash for `-AgentNameKey`). An expectation can list `windows` (`session`, `project`, optional `startOffsetMs`) and `sessions` (`id`, `project`, optional `windowId` and `startOffsetMs`) that the replay registers with a window-gated forwarder's control API (`-ControlEndpoint`, `-ControlToken`) before sending. For an expectation in which nothing should pass, use a `-SettleSeconds` longer than the gate's hold.

## Adding a recording

1. Record in a disposable VS Code profile with the Collector `file` exporter and no other destination.
2. Sanitize it:

   ```powershell
   ./scripts/sanitize-otlp.ps1 -Path raw.jsonl -OutputPath fixtures/copilot-otlp/<client>-<version>-<harness>.jsonl
   ```

   IDs, hashes, models, and private names get consistent synthetic values; content-like fields become `CANARY-content`
   so the replay proves they are still dropped; other free text becomes `redacted`. Pass `-KeepValue` for public
   built-in names that the expectation needs.
3. Review the result under the [public-safe rules](../../CONTRIBUTING.md#public-safe-contributions). The sanitizer is a
   first pass, not a guarantee.
4. Write the `.expect.json` and run the replay against the local quick start.
