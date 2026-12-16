# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [5.0.2] - 2026-12-16

### Fixed

- AGY: when `agy acp` starts without a model list (its Google API request failed, usually a transient network error), the first turn failed with "plan model not specified". The bridge now retries opening the session up to 4 times, 3 seconds apart, until the list is present, then proceeds as before.

## [5.0.1] - 2026-12-08

### Changed

- Research mode, frontier AI research: before each run, Claude sends Gemini the config changes nobody asked for that it kept, and reverts or improves any that Gemini considers a deliberate hold-back.
- Research guidelines: diff each run's config against the protocol and the last comparable run before launch; check the diff against the request and trace new filters, exclusions, limits and self-set rules to a source; treat zero-item or idle-GPU runs as failed and check quality gates on clean reference inputs; compare curves at matched steps and keep proxy metrics apart from the target; Gemini reviews claims against logs, outputs and diffs instead of Claude's summary.

## [5.0.0] - 2026-12-07

### Added

- AGY: support [agy-fast](https://github.com/INK-Q/agy-fast). The bridge mounts its MCP server (which `agy acp` leaves out although its rules still ask for its tools), mirrors `apply_edits` as `Edit`/`Write` (plus its `verify` command), `run_checks` as `Bash` with all commands and output, and applies the sandbox to its tools by what they do instead of declining them as unknown.
- The opt-in `orchestrator` setting appends the plugin's `ORCHESTRATOR.md` routing protocol to the system prompt. It defaults to `off`. Its `research` value also appends `ORCHESTRATOR-RESEARCH.md`, which adds research guidelines for CS, AI and software-engineering work and has Claude exchange ideas with Gemini on every substantive idea in frontier AI research.

### Fixed

- Codex: show each command of a parallel Code Mode script (`Promise.allSettled` over `exec_command`) as its own `Bash` call with its exit code, instead of one call holding the raw JSON result with failures shown as successes.
- AGY report footers say `run tokens`, since AGY counts only the current run, not the whole session as Codex does.
- Codex footers spell the sandbox as the settings do (`read-only`, `workspace-write`, `danger-full-access`).
- `/codex` and `/agy` no longer repeat the plugin name that Claude Code already shows before their output.

## [0.4.1] - 2026-12-07

### Fixed

- Deliver backend message results before waiting on newly mirrored commands, including when Claude stores results in separate transcript rows.
- Route subagents by their registered type when another mod changes the requested type. Return message routing to Claude when an agent stops during registration or before its first step.
- Isolate each helper control socket in a private directory, close stalled HTTP connections, and finish cleanup before exiting on cancellation. Close the AGY MCP subprocess cleanly if its stdout pipe is lost.
- Report late steer acknowledgements as unconfirmed when their run has already ended. Scope Codex session naming locks to the active Codex home, bound the wait for a busy lock, and release it when a naming request is interrupted.
- Keep AGY's final quota or sign-in diagnostic on disconnect, limit the messaging permission exception to the bridge MCP tool, and report completed read-only mutations without diffs.
- Show failed backend status queries, unavailable AGY session lists and plugin-order write errors in the slash commands. Run both Node helper suites in CI.

## [0.4.0] - 2026-12-06

### Breaking

- **Renamed plugin and marketplace to `cc-subagent-bridge`** (from `cc-codex-bridge`). Subagent types are now `cc-subagent-bridge:codex` and `cc-subagent-bridge:agy`, reports share a unified `[cc-subagent-bridge]` footer tag (legacy `[cc-codex-bridge]` / `[cc-agy-bridge]` footers remain resumable), and AGY's session store lives at `${XDG_STATE_HOME:-~/.local/state}/cc-subagent-bridge/agy-sessions.json`. Reinstall under the new plugin name and re-save `/config` options.

### Added

- **Google Antigravity (`agy`) subagent backend (`cc-subagent-bridge:agy`)**: drives `agy acp --stdio` (ACP JSON-RPC 2.0) alongside Codex, with `@agy` prompt directives (`model`, `name`, `effort`, `sandbox`, `new`), native `Bash` / `Edit` / `Write` mirroring, unified diff conversion, and `/agy` + `/agy order` commands.
- **Conservative upper-bound configuration**: six `agy*` settings (`agyModel`, `agyEffort`, `agySandbox`, `agyApproval`, `agySteer`, `agyPath`) layered with `min` semantics on top of Claude's `permissionMode`.
- **AGY → Claude `SendMessage`**: local stdio MCP bridge server ([`bin/agy/mcp-bridge-server.mjs`](bin/agy/mcp-bridge-server.mjs)) injected via ACP `mcpServers`, exposing only `send_message` over the helper control socket.
- **Mid-turn steer modes (`agySteer`)**: defaults to `queue` (follow-up turn after current completion, merged with `---`) with optional `interrupt-and-resend` preemption (`session/cancel` + combined resend).
- **1x billing tier & safety guardrails**: strict `--agent` / `-agent` argv rejection, no custom `.agents/agents/*` profiles, immediate `halt` (zero retries, no ACP `authenticate`) on 429/quota or auth errors, `*_once`-only permission replies, and locked atomic session index (`agy-sessions.json`).

### Changed

- Extracted a shared multi-backend plugin core (`hooks/core/{bridge,runner,mirror,step,order,types}.ts`) and isolated backend adapters under `hooks/backends/{codex,agy}/`.
- Documented the 5-subagent concurrency guidance for both Codex and AGY backends and clarified in the Security / Known limitations sections that AGY `mode='plan'` is only prompt-level guidance when `dangerouslySkipPermissions: true` is enabled in `~/.gemini/antigravity-cli/settings.json`.

### Fixed

- Preserved AGY session name and selected model across `SendMessage` and `name=` resumptions even when newly spawned `agy acp` processes initialize with global defaults.
- Refreshed AGY `effectiveModel` and baseline `thought_level` whenever `thought_level` is set explicitly or stepped via `effortStep`, fixing stale compound suffixes (such as `gemini-4-carbon-low/high` or `gemini-4-neon-high/low`) while still omitting redundant default suffixes when no effort override is requested.
- Fixed a startup race in `bin/codex-agent.mjs` where `spawn` `ENOENT`/early-exit errors fired before `server.initialize()` registered a pending waiter, causing `codexPath` failures to hang instead of returning immediately.
- Added early fatal-error tracking in `bin/agy/acp-client.mjs` (`fatalError` + `stdin.on('error')`) for spawn/early-exit symmetry.

## [0.3.0] - 2026-10-25

### Changed

- **Breaking:** the repository, the marketplace and the plugin are all renamed to `cc-codex-bridge` (from `claude-codex-bridge` and `codex-bridge`). The agent type is now `cc-codex-bridge:codex`, and reports end with a `[cc-codex-bridge]` line. Reinstall under the new name and set your options again; see [Upgrading from 0.2.x](README.md#upgrading-from-02x).

### Added

- The project is open source under the MIT License.
- An English README, contribution and security guides, a code of conduct, issue and pull request templates, and CI that validates and tests the plugin.
- `license`, `homepage` and `repository` in the plugin manifest.

## [0.2.3] - 2026-10-20

### Fixed

- Some long commands appeared twice, the second time empty. This happened when a code-mode script started a command with `yield_time_ms` and returned while it still ran. A command now counts as reported from its start.

## [0.2.2] - 2026-10-20

### Changed

- A command codex starts appears as a Bash call right away and gets its output when it ends, so the agent view and monitoring mods show what is running and for how long.
- Failed and declined commands answer with the same error a native Bash failure gives.
- Delete and move calls name their paths, and a failed move shows as failed.

### Fixed

- A continuation run keeps usage that was not reported yet.
- If the mirrored tool hooks fail, they refuse the call instead of falling through to Claude Code's own tools.

## [0.2.1] - 2026-10-19

### Added

- A plugin order check, so mods listed after the bridge are reported in `/codex`, since they cannot see codex tool calls.
- `/codex order` moves the bridge last in `enabledPlugins`.

## [0.2.0] - 2026-10-19

### Added

- Codex work is mirrored as native tool calls: commands as Bash, file changes as Edit with a diff, new files as Write.
- Codex can message Claude through a `send_message` tool, which the plugin answers with a real SendMessage from the subagent.
- Messages sent before the first codex turn starts, or after it ends but before the report is delivered, are taken in.
- Code-mode commands that the app server leaves out are recovered from the rollout.

### Changed

- The helper's event stream is read inside each step.
- A SendMessage the bridge makes for codex is allowed past auto mode's classifier, since it is codex's own decision.

## [0.1.0] - 2026-10-19

### Added

- The first release: OpenAI Codex as a native Claude Code subagent. The `turn.step` hook answers the agent's model requests with codex through `codex app-server`.
- The `@codex` directive, with model, name, effort, fast, sandbox and new.
- Named sessions that can be resumed, kept unique across parallel helpers.
- SendMessage steers a running codex turn. TaskStop interrupts it.
- Reports are delivered with or without SubagentHandback.
- The `/codex` command, plugin settings in `/config`, and a marketplace manifest.

[5.0.1]: https://github.com/AcceleratorPan/cc-subagent-bridge/compare/cc-subagent-bridge--v5.0.0...cc-subagent-bridge--v5.0.1
[5.0.0]: https://github.com/AcceleratorPan/cc-subagent-bridge/compare/cc-subagent-bridge--v0.4.1...cc-subagent-bridge--v5.0.0
[0.4.1]: https://github.com/AcceleratorPan/cc-subagent-bridge/compare/8bc42f1...cc-subagent-bridge--v0.4.1
[0.4.0]: https://github.com/AcceleratorPan/cc-subagent-bridge/compare/v0.3.0...8bc42f1
[0.3.0]: https://github.com/AcceleratorPan/cc-subagent-bridge/compare/812177b...v0.3.0
[0.2.3]: https://github.com/AcceleratorPan/cc-subagent-bridge/compare/6fec4ed...812177b
[0.2.2]: https://github.com/AcceleratorPan/cc-subagent-bridge/compare/e6d8d54...6fec4ed
[0.2.1]: https://github.com/AcceleratorPan/cc-subagent-bridge/compare/f6f603a...e6d8d54
[0.2.0]: https://github.com/AcceleratorPan/cc-subagent-bridge/compare/78d725c...f6f603a
[0.1.0]: https://github.com/AcceleratorPan/cc-subagent-bridge/commits/78d725c
