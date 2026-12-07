# Security Policy

## Supported versions

Only the latest release gets security fixes. Update with `claude plugin update cc-subagent-bridge@cc-subagent-bridge`.

## Reporting a vulnerability

Please report vulnerabilities privately through [GitHub's private vulnerability reporting](https://github.com/AcceleratorPan/cc-subagent-bridge/security/advisories/new), not in a public issue.

Include the impact, the steps to reproduce it, and the versions of the plugin, Claude Code and the affected backend CLI. The maintainer aims to reply within a week. Once a fix is released, the advisory will be published, with credit to you unless you ask otherwise.

## Scope

The plugin connects Claude Code to backend CLIs that can run commands on your machine.

**In scope**

- A backend gets wider permissions than the bridge settings and directive allow.
- Another local user can reach or drive the helper's control socket in its private per-run directory under `$XDG_RUNTIME_DIR` or `/tmp`.
- The plugin leaks or corrupts transcripts, rollouts or settings.

**Out of scope**

- Backend actions governed directly by the backend's own permission rules.
- `bypassPermissions` giving Codex `danger-full-access` under the default `follow-claude` setting.
- Decisions Codex, AGY or Claude make within their permitted scope.

See the [Security section of the README](README.md#security) for the trust model. Report vulnerabilities in Claude Code to Anthropic, Codex to OpenAI, and AGY to Google Antigravity's maintainers.
