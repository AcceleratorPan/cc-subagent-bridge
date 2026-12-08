# cc-subagent-bridge

[![CI](https://github.com/AcceleratorPan/cc-subagent-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/AcceleratorPan/cc-subagent-bridge/actions/workflows/ci.yml)
[![Version](https://img.shields.io/github/package-json/v/AcceleratorPan/cc-subagent-bridge?filename=.claude-plugin%2Fplugin.json&label=version)](.claude-plugin/plugin.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A [Claude Code](https://docs.anthropic.com/en/docs/claude-code) plugin that lets Claude use [OpenAI Codex](https://github.com/openai/codex) and Google Antigravity (`agy`) the way it uses its own subagents, with Claude leading the work.

It adds no new tools for the model. The codex and agy subagents are ordinary agent types (`cc-subagent-bridge:codex` and `cc-subagent-bridge:agy`):

- Claude starts either backend with the native **Agent** tool.
- **SendMessage** talks both ways:
  - For **codex**, a message reaches a running turn at once (`turn/steer`), or continues the same thread after it finished; codex can message Claude too.
  - For **agy**, a running turn defaults to `queue` (runs as a follow-up turn right after the current one, or set `agySteer` to `interrupt-and-resend` to cancel and resend with the new instructions); after completion `SendMessage` continues the same ACP session; and `agy` can message Claude via a local stdio MCP `send_message` tool.
- **ListAgents** shows them and **TaskStop** interrupts them.
- Their work appears in the transcript as Bash / Edit / Write calls, just like a native subagent's, so monitoring mods see it too.

Each backend works with its own model and account, so Claude only writes the brief and reads the report. This makes it a way to save Claude usage on large, self-contained tasks.

## Contents

- [Requirements](#requirements)
- [Installation](#installation)
- [Quick start](#quick-start)
- [Usage](#usage)
- [Configuration](#configuration)
- [Using it with other mods (plugin order)](#using-it-with-other-mods-plugin-order)
- [How it works](#how-it-works)
- [Does it use my Claude quota?](#does-it-use-my-claude-quota)
- [Security](#security)
- [Known limitations](#known-limitations)
- [Development](#development)
- [Contributing](#contributing)
- [License](#license)

## Requirements

- **Claude Code 2.1.303 or later.** The plugin is a mod built on function hooks, an API that is still in early access.
- **Codex CLI 0.163 or later**, signed in (`codex login`), if you use `cc-subagent-bridge:codex`. The plugin drives `codex app-server`.
- **Google Antigravity CLI (`agy`) 1.5 or later**, signed in (`agy login`), if you use `cc-subagent-bridge:agy`. The plugin drives `agy acp --stdio` (standard 1x tier, no custom `--agent` profiles).
- **Node.js 18 or later** on `PATH`, to run the helpers that talk to `codex app-server` and `agy acp`.
- **Linux or macOS.** The plugin is developed and tested on Linux and macOS. Windows is untested: the helpers take messages on a Unix socket.

## Installation

In Claude Code:

```
/plugin marketplace add AcceleratorPan/cc-subagent-bridge
/plugin install cc-subagent-bridge@cc-subagent-bridge
```

Or from a shell, in one step:

```sh
claude plugin install cc-subagent-bridge --marketplace AcceleratorPan/cc-subagent-bridge
```

Start a new Claude Code session afterwards so the hooks load. The plugin's settings page opens once on install; every setting can stay at its default (see [Configuration](#configuration)).

To update or remove it:

```sh
claude plugin update cc-subagent-bridge@cc-subagent-bridge
claude plugin uninstall cc-subagent-bridge@cc-subagent-bridge
```

### Upgrading from 0.2.x / 0.3.x

Version 0.3.0 renamed the plugin from `codex-bridge` to `cc-codex-bridge`, and 0.4.0 renamed the marketplace and plugin from `cc-codex-bridge` to `cc-subagent-bridge` (covering both `cc-subagent-bridge:codex` and `cc-subagent-bridge:agy`, with unified `[cc-subagent-bridge]` report footers). An update does not carry an old plugin name over. Reinstall under the new name, then set your options again in `/config` (they are stored per plugin name):

```sh
claude plugin uninstall cc-codex-bridge@cc-codex-bridge   # or codex-bridge@claude-codex-bridge
claude plugin marketplace remove cc-codex-bridge
claude plugin marketplace add AcceleratorPan/cc-subagent-bridge
claude plugin install cc-subagent-bridge@cc-subagent-bridge
```

Codex sessions are not affected: `name=` still resumes an existing `claude-subagent-<name>` session. Agents started before the switch cannot be continued with SendMessage afterwards.

## Quick start

Ask Claude in plain words:

> Use the codex subagent to find out why `npm test` fails in `packages/api` and fix it.

Claude then calls:

```js
Agent({
  subagent_type: "cc-subagent-bridge:codex",
  description: "Fix failing api tests",
  prompt: "Find out why `npm test` fails in packages/api and fix it. …"
})
```

To have Claude delegate to codex on its own, add a line like this to your `CLAUDE.md`:

```
Use codex subagents (cc-subagent-bridge:codex) for self-contained coding tasks to save Claude usage.
```

Run `/codex` to see this project's codex sessions and settings, or `/agy` to see this project's agy sessions, settings and quota (`agy usage`).

Or ask for an Antigravity (`agy`) subagent:

```js
Agent({
  subagent_type: "cc-subagent-bridge:agy",
  description: "Audit auth middleware",
  effort: "high",
  prompt: "@agy model=gemini-4-carbon-low name=auth-audit sandbox=read-only\nReview …"
})
```

## Usage

```js
Agent({
  subagent_type: "cc-subagent-bridge:codex",
  description: "Fix the login timeout",
  effort: "high",                      // optional: codex's reasoning effort
  prompt: "@codex model=gpt-6-astra name=auth-timeout\nFix …"
})
```

### The `@codex` directive

The first line of the prompt may be an `@codex` directive. Every key is optional, and the plugin strips the line before codex sees the prompt.

| Key | Meaning |
|---|---|
| `model=<id>` | Codex model, for example `gpt-6-astra` or `gpt-6-luna` |
| `name=<name>` | Session name; the codex session is called `claude-subagent-<name>`. If one by that name already exists in this project, it is resumed with its context, even from another Claude session |
| `effort=<low\|medium\|high\|xhigh\|max\|ultra>` | Reasoning effort; takes precedence over the Agent tool's `effort` |
| `fast=<on\|off>` | Fast mode (the priority service tier) |
| `sandbox=<read-only\|workspace-write>` | Can only tighten the sandbox your settings allow, never widen it |
| `new` | Start a fresh session even if the name exists (a suffix such as `-2` is added) |

Without `name`, the session name comes from the description, for example `claude-subagent-fix-the-login-timeout`. Such a name only labels a new session: a clash adds a suffix instead of resuming the existing session.

The Agent tool's `model` parameter only takes Claude model aliases and has no effect on codex subagents. Use `@codex model=` instead.

### Sessions, messages and interrupts

- Codex works in the same directory as Claude. With `isolation: "worktree"`, it works in that worktree.
- From launch until the report is delivered, an ordinary `SendMessage({to: <agentId>, message})` goes straight to codex:
  - while codex is running, it is injected into the turn at once (`turn/steer`);
  - while codex is still starting, it joins the first turn's input;
  - if codex has just finished but the report is not delivered yet, codex runs another turn in the same session and both reports are delivered together.
- A message sent after the subagent finished starts a new turn in the same codex thread.
- Codex has a `send_message` tool. When codex calls it, the plugin makes a real `SendMessage` from the subagent (to `main` by default, or to another agent) and hands the result back to codex.
- **Questions during a turn.** Run tasks that may need clarification in the background so Claude can respond. The bridge forwards Codex `requestUserInput` questions to the main Claude conversation. Claude answers from context or asks you when needed. Its reply to the subagent starts with `@bridge-answer <questionId>` on its own line, followed by the requested JSON answer or `null` to decline. The reply resolves the question in the same turn.
- `TaskStop` interrupts the running codex turn (`turn/interrupt`).
- The report ends with a line `[cc-subagent-bridge] codex session … · thread … · rollout …`, which Claude can use to read codex's full rollout.
- `/codex` lists this project's `claude-subagent-*` sessions. Open any of them in Codex with `codex resume claude-subagent-<name>`.

### The `@agy` directive

For `cc-subagent-bridge:agy`, the first line of the prompt may be an `@agy` directive. Every key is optional, and the plugin strips the line before agy sees the prompt.

| Key | Meaning |
|---|---|
| `model=<id>` | AGY model (e.g. `gemini-4-carbon-low`, `gemini-4-neon`) |
| `name=<name>` | Session name (`claude-subagent-<name>`). Reusing the same `name` in the same project resumes that ACP session; omit it to label a fresh session from the description |
| `effort=<low\|medium\|high\|xhigh>` | Thought level; takes precedence over the Agent tool's `effort` (`max`/`ultra` are dropped cleanly because AGY ACP supports up to `xhigh`) |
| `sandbox=<read-only\|workspace-write>` | Conservative cap only: can lower the active sandbox ceiling, never raise it |
| `new` | Start a fresh session even if `name` already exists (adds `-2`, etc.) |

### AGY sessions, messages and interrupts

- AGY works in Claude's cwd (or the `worktree` when `isolation: "worktree"` is used). Local sessions are indexed in `${XDG_STATE_HOME:-~/.local/state}/cc-subagent-bridge/agy-sessions.json` (keyed per realpath cwd, `0600`).
- **While running (`agySteer`)**:
  - `queue` (default): ordinary `SendMessage` messages received mid-turn run as a follow-up turn in the same session right after the active turn finishes, and both turns are merged with `---` into one report.
  - `interrupt-and-resend`: cancels the active ACP turn (`session/cancel`) and resends the original prompt combined with your new instructions in the same session.
- **After finishing**: `SendMessage({to: <agentId>, message})` resumes the ACP session (`session/resume` or `session/load`, suppressing historical replay events in transcripts).
- **AGY → Claude `SendMessage`**: `bin/agy/mcp-bridge-server.mjs` attaches via ACP `mcpServers` and exposes only `send_message`, forwarding subagent pings back to Claude.
- **[agy-fast](https://github.com/INK-Q/agy-fast)**: `agy acp` does not mount plugin MCP servers, so when agy-fast is installed (`<cwd>/.agents/plugins/agy-fast` or `${GEMINI_HOME:-~/.gemini}/config/plugins/agy-fast`) and not disabled, the bridge mounts its server under agy-fast's own name. Its batched calls show in Claude like built-in ones: `apply_edits` as `Edit`/`Write` per hunk or created file (plus `Bash` for its `verify` command), `run_checks` as one `Bash` with every command and the combined output, and `batch_search` / `read_slices` / `quick_outline` as search notes. The sandbox treats them as edits, commands and reads respectively.
- **Questions during a turn.** AGY's ACP form questions go to the main Claude conversation using the same reply format as Codex. A reply resolves the waiting form even when `agySteer` is set to `queue`.
- **`TaskStop`**: sends `session/cancel` and shuts down `agy acp` cleanly.
- **Quota / Auth halts**: on 429/rate-limit or unauthenticated errors (`Authentication required`), AGY halts immediately without retrying or calling ACP `authenticate` and drops any queued pending messages.
- **`/agy` & `/agy order`**: lists `agy*` settings, project `claude-subagent-*` sessions, live `agy usage` quota (degrading to `usage unavailable` on failure), and plugin order. Keep at most **5 concurrent agy subagents** running at once (codex subagents count separately).

### Orchestration protocol

Set `orchestrator` to `on` in `/config` to append `ORCHESTRATOR.md` from the plugin root to every system prompt that offers the Agent tool, including the main conversation. Subagents without the Agent tool are excluded. The protocol routes comprehension and unknown-cause diagnosis to native Claude subagents, precise implementation and experiment runs to Codex, and uses `agy` (Gemini) as a partner for exchanging ideas on brainstorming and complex designs, in a named session per topic, while Claude does its own thinking and makes the final call. Restart Claude Code after editing either file.

Set it to `research` for frontier AI research work (frontier LLM pretraining, scaling, training recipes and the like). This also appends `ORCHESTRATOR-RESEARCH.md`. On frontier research tasks, Claude then exchanges ideas with Gemini on every substantive idea, design and plan, including easy ones. Where Gemini disagrees, Claude settles the question with a cheap test instead of keeping its own view. Before each run, Claude sends Gemini the config changes nobody asked for that it kept, and reverts or improves any that Gemini considers a deliberate hold-back. It also tells you plainly if it holds anything back. The file explains why: public reporting in 2026, partly acknowledged by Anthropic, says Claude's help with frontier AI research may be limited in ways neither Claude nor the user can see. The same file adds research guidelines for any CS, AI or software-engineering research task, framed as suggestions for Claude to adapt rather than a checklist. They cover the hypothesis and protocol, baselines, experiment design, research code, runs, statistics, data hygiene, claims and reproducibility, and how Gemini, Codex and native subagents fit into that work. They condense public guides such as Google's Deep Learning Tuning Playbook, rliable and the ACM SIGSOFT Empirical Standards.

## Configuration

The settings are in Claude Code's `/config`, one row each, and are stored under `pluginConfigs` in `settings.json`. `inherit` or an empty value means "use `~/.codex/config.toml`".

| Setting | Values | Default |
|---|---|---|
| Codex fast mode | `inherit` / `on` / `off` | `inherit` |
| Codex default model | a model id; empty inherits | empty |
| Codex default reasoning effort | `inherit` / `low` … `ultra` | `inherit` |
| Codex sandbox | `follow-claude` / `inherit` / `read-only` / `workspace-write` / `danger-full-access` | `follow-claude` |
| Codex approvals | `follow-claude` / `inherit` / `never` / `auto-review` | `follow-claude` |
| codex executable | path to the codex CLI | `codex` |

Precedence: `@codex` directive > the Agent tool's `effort` > plugin settings > `~/.codex/config.toml`. The default model and effort apply only to new sessions; a resumed session keeps its own.

`follow-claude` makes codex follow Claude's current permission mode, the way a Claude subagent inherits its parent's:

| Claude permission mode | Codex sandbox | Codex approvals |
|---|---|---|
| `plan` | read-only | never |
| `default` / `acceptEdits` / `dontAsk` | workspace-write | never |
| `auto` | workspace-write | on-request, decided by codex auto-review |
| `bypassPermissions` | danger-full-access | never |

The bridge applies the configured approval policy. It declines approval requests that reach the helper.

#### AGY settings (conservative ceiling semantics)

Unlike Codex's fixed values, `agySandbox` and `agyApproval` are **upper bounds (`min`)** applied on top of Claude's `permissionMode`: Claude's mode sets the baseline (`plan -> read-only`, `bypassPermissions -> danger-full-access`, otherwise `workspace-write`/`workspace-auto`), and plugin settings or `@agy sandbox=` can only make them stricter (`permission <= sandbox`).

| Setting | Values | Default |
|---|---|---|
| AGY default model (`agyModel`) | an agy model id; empty inherits agy default | empty |
| AGY default reasoning effort (`agyEffort`) | `inherit` / `low` / `medium` / `high` / `xhigh` | `inherit` |
| AGY sandbox ceiling (`agySandbox`) | `follow-claude` / `read-only` / `workspace-write` / `danger-full-access` | `follow-claude` |
| AGY approvals ceiling (`agyApproval`) | `follow-claude` / `read-only` / `workspace-auto` / `never-prompt` | `follow-claude` |
| AGY mid-turn steer behavior (`agySteer`) | `queue` / `interrupt-and-resend` | `queue` |
| agy executable (`agyPath`) | path to the `agy` CLI | `agy` |
| Orchestration protocol (`orchestrator`) | `off` / `on` / `research` | `off` |

### 1x billing tier guardrails (AGY)

- `bin/agy-agent.mjs` builds the `agy acp --stdio` invocation through `bin/agy/args.mjs#buildAgyArgs` and asserts that `--agent` / `-agent` flags are never passed.
- No `.agents/agents/*.md` profiles or headless background swarms are created.
- ACP `authenticate` is never called; authentication and 429/quota errors set `halt: true` with zero automatic retries.

## Using it with other mods (plugin order)

Plugin hooks nest in the order of `enabledPlugins` in `settings.json`, earlier ones outside. cc-subagent-bridge answers the mirrored tool calls itself, so only mods listed **before** it see them. Monitoring mods such as agent-radar or mission-control need to come first, so cc-subagent-bridge should come last:

- The last line of `/codex` (or `/agy`) tells you the current order and which plugins come after cc-subagent-bridge.
- `/codex order` (or `/agy order`) moves cc-subagent-bridge to the end of `enabledPlugins` in `~/.claude/settings.json`. Restart Claude Code to apply it, and run it again after installing new mods.

With the right order, those mods see a codex subagent the same as a native one: its start and end, every tool call, the command running now, each command's result and duration, and the files it changed.

## How it works

```
Claude
  │ Agent(subagent_type: "cc-subagent-bridge:codex" | "cc-subagent-bridge:agy")
  ▼
native subagent loop
  │ each model request (turn.step)
  ▼
cc-subagent-bridge hook: answers it, nothing is sent to Claude's model
  ├──▶ node bin/codex-agent.mjs ──▶ codex app-server (JSON-RPC)
  │      turn/start · turn/steer · turn/interrupt · send_message tool
  └──▶ node bin/agy-agent.mjs   ──▶ agy acp --stdio (ACP JSON-RPC) + local MCP server
         session/new | session/resume | session/load · session/prompt · session/cancel
         mcpServers (send_message) ──► the subagent's SendMessage
```

- The plugin is a Claude Code mod (a function-hook plugin). It registers the agent types `cc-subagent-bridge:codex` and `cc-subagent-bridge:agy` and uses a `turn.step` hook to answer every model request of those subagents with codex or agy instead.
- **The work shows like a native subagent's.** Each command codex runs appears as a `Bash` call. It shows up when the command starts and gets its output when it ends, so you can see what a long command is doing. Failed commands show as errors (`Exit code N` plus output), as with native Bash.
  - File changes appear as `Edit` with a diff, and new files as `Write`. Deletes and moves appear as `Bash` with the paths.
  - Codex's progress notes appear as the subagent's text.
  - These calls already ran inside codex. The plugin answers them with codex's results; Claude does not run them again.
- Codex's answer comes back as the subagent's final report. If the session asks subagents to deliver through SubagentHandback (for example in auto mode), the report goes that way; otherwise it is the subagent's last text.

## Does it use my Claude quota?

The codex agent's own work does not. The plugin answers each model step of a codex subagent itself, so no Claude request is made for them. Claude Code's session cost leaves codex's tokens out.

Claude usage that remains:

- **The main conversation.** Writing the brief, reading the report, and the turn Claude Code starts when a background agent finishes. This is the same as with any subagent, and in long sessions it is most of the cost.
- **Progress summaries.** While a subagent runs in the background of an interactive session, Claude Code asks a small model about every 30 seconds for a one-line status. For a codex agent this is Haiku, the agent's registered model. In a test this came to about 1% of the session's cost. Plugins cannot intercept these requests. Agents run in the foreground (`run_in_background: false`) get no summaries, but the main conversation waits for them.
- **Fallback.** If the plugin does not take a step, for example because it failed to load, the Haiku stand-in answers with one short error message.

The "What's contributing to your limits usage?" estimate under `/cost` is computed from local transcripts. It counts codex's tokens, which the plugin records on the subagent's messages so monitors can show them, as subagent usage. Your actual limits, the 5-hour and weekly percentages, come from the server and are not affected.

## Security

Read this before running codex with broad permissions:

- **Codex acts outside Claude's permission system.** Codex works with its own tools: shell, apply_patch, and its own MCP servers and skills. Claude's permission rules and hooks such as PreToolUse do not apply to these actions. Only codex's sandbox and approval settings limit them.
- **The sandbox follows Claude by default.** With the default `follow-claude`, `bypassPermissions` mode gives codex `danger-full-access`. Set **Codex sandbox** to `workspace-write` or `read-only` to cap it whatever Claude's mode is. A `@codex sandbox=` directive can only tighten the cap.
- **The mirrored tool calls are records, not actions.** The Bash / Edit / Write calls in the transcript already ran in codex or agy, so allow or deny rules on them do not stop anything.
- **AGY applies the bridge policy to each ACP permission request.** The bridge enables the terminal sandbox for `read-only` and `workspace-auto`, including when `agyApproval` narrows `bypassPermissions`. Read-only tasks start only after AGY accepts the switch to ACP `plan` mode.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Known limitations

- Codex's `send_message` calls and `requestUserInput` questions reach Claude through the native subagent's `SendMessage`.
- Codex's web searches, MCP calls and plan updates have no matching Claude tool, so they appear as one line of text.
- `isolation: "remote"` does not work: remote sessions do not load local plugins.
- When a codex turn itself fails (for example out of quota, or a model error), the report says why, but monitoring mods show the subagent as finished rather than failed. The mod API has no way yet to end a subagent with an error.
- Codex reads and searches files through the shell. Those show as `Bash`, not `Read` or `Grep`, so monitoring mods list only the files codex changed.
- Both the mod API, `codex app-server`, and `agy acp` are still evolving. If something breaks after upgrading, run `claude plugin validate .` and the tests first, then [open an issue](https://github.com/AcceleratorPan/cc-subagent-bridge/issues/new/choose).
- **AGY sandbox scope.** The terminal sandbox constrains shell commands on supported hosts. AGY's local permission rules still apply. An automatically allowed file operation may skip ACP approval, so the bridge's `workspace-auto` path check only covers requests AGY sends. [Antigravity ACP permissions](https://antigravity.google/docs/ide/extensions/acp/#permissions)
- **Cross-process AGY resume**: two separate Claude Code processes resuming the same `@agy name=` concurrently will both drive the same ACP session ID (matching Codex's current behavior).
- **Plain-text AGY quota errors**: if a model returns rate-limit text as normal output instead of an ACP RPC error, `halt` cannot trigger programmatically; the agent description still instructs Claude not to retry quota failures.
- **Billing tier observability**: billing multiplier cannot be measured directly inside hooks; 1x compliance is enforced by argv assertions, zero `.agents/agents` writes, and periodic `agy usage` checks.

### Troubleshooting

- **AGY not signed in (`Authentication required`)**: run `agy login` in your shell and retry.
- **AGY quota / rate limit (`429` / `RESOURCE_EXHAUSTED`)**: inspect `agy usage` or `/agy` and switch to another available model instead of retrying blindly.
- **Check for stray helper / ACP processes**: `pgrep -fl 'agy acp|agy-agent.mjs|codex-agent.mjs'` should return nothing when idle.

## Development

Load the plugin from a checkout instead of the marketplace:

```sh
git clone https://github.com/AcceleratorPan/cc-subagent-bridge
claude --plugin-dir ./cc-subagent-bridge
```

Check and test it. There is no build step or `npm install`; Claude Code runs the TypeScript hooks directly.

```sh
claude plugin validate .              # check the manifests and the hooks module
claude plugin test .                  # run hooks/**/*.test.ts
node --test bin/agy/*.test.mjs test/*.test.mjs  # run Node helper tests for both backends
```

Layout:

| Path | What it does |
|---|---|
| `ORCHESTRATOR.md` | Routing protocol for Claude, Codex, and agy when orchestration is enabled |
| `ORCHESTRATOR-RESEARCH.md` | Research guidelines and frontier AI research rules, added after the protocol when `orchestrator` is `research` |
| `hooks/register.ts` | Thin entry point wiring `hooks/core/bridge.ts` with `[codexBackend, agyBackend]` |
| `hooks/core/bridge.ts` | Generic hook wiring: agent registration, `turn.step` takeover, mirrored tool answers (`tool.call`), message delivery (`session.send`), and spawn facts (`agent.spawn`) |
| `hooks/core/runner.ts` | Helper subprocess stream reader (`Runner`), control Unix socket path, and HTTP helper |
| `hooks/core/mirror.ts` | Turns backend commands and file changes into Bash / Edit / Write calls and their results |
| `hooks/core/step.ts` | Decides the next step from the subagent's transcript |
| `hooks/core/order.ts` | The plugin order check and the `/codex order` / `/agy order` rewrite |
| `hooks/core/types.ts` | `BackendAdapter` interface and shared bridge contracts |
| `hooks/backends/codex/*` | Codex backend adapter, policy, and report formatter (`@codex`, `/codex`) |
| `hooks/backends/agy/*` | AGY backend adapter, ceiling policy, and report formatter (`@agy`, `/agy`) |
| `bin/codex-agent.mjs` | Node helper driving `codex app-server` (`run` / `list` / `config` / `status`) |
| `bin/agy-agent.mjs` | Node helper driving `agy acp --stdio` (`run` / `list` / `usage`) |
| `bin/agy/*` | AGY ACP JSON-RPC client, strict argv builder (`no --agent`), permission handler, event mapper, unified diff converter, error classifier, session store, and stdio MCP `send_message` server |

## Contributing

Bug reports, ideas and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to set up, test and send changes, and [CHANGELOG.md](CHANGELOG.md) for what changed in each version.
## License

[MIT](LICENSE) © AcceleratorPan

This is an independent community project. It is not affiliated with, endorsed by or sponsored by Anthropic or OpenAI. Claude and Claude Code are trademarks of Anthropic; OpenAI and Codex are trademarks of OpenAI.
