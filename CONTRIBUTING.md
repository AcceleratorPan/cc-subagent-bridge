# Contributing

Thanks for helping improve cc-subagent-bridge. Bug reports, ideas and pull requests are all welcome, in English or Chinese.

## Reporting a bug

[Open an issue](https://github.com/AcceleratorPan/cc-subagent-bridge/issues/new/choose) using the bug report form. Please include:

- the versions of Claude Code (`claude --version`), the affected backend (`codex --version` or `agy --version`), Node.js and the plugin
- what you asked Claude to do and what happened
- the output of `/codex` or `/agy`
- if you can, a debug log (`claude --debug-file <path>`) with secrets removed.

For security problems, do not open an issue; follow [SECURITY.md](SECURITY.md) instead.

## Setting up

Use the Claude Code, Node.js and backend versions listed in the [README](README.md#requirements). The automated tests use fixtures for both backends and require no backend sign-in.

```sh
git clone https://github.com/AcceleratorPan/cc-subagent-bridge
cd cc-subagent-bridge
claude --plugin-dir .
```

If you also have the plugin installed from the marketplace, disable it while you work on a checkout, so that only one copy registers hooks.

Claude Code runs the TypeScript hooks directly. Both helpers in `bin/` use plain Node.js with no dependencies.

## Checks

Run these before you open a pull request. CI runs the same checks:

```sh
claude plugin validate .
claude plugin test .
node --test bin/agy/*.test.mjs test/*.test.mjs
```

Hook unit tests live in `hooks/`, AGY helper unit tests in `bin/agy/`, and helper integration tests for both backends in `test/`. Put backend-agnostic hook logic in `hooks/core/`, backend-specific logic in `hooks/backends/<id>/`, and keep `hooks/register.ts` to wiring.

For changes to host or backend integration, try the affected backend in a scratch directory with a signed-in CLI.

1. Start `claude --plugin-dir <checkout>` and ask Claude to run a Codex or AGY subagent on a small task in the background.
2. While it runs, send it a message with SendMessage and check delivery according to the backend's steer mode.
3. Check that the commands and file changes show as Bash / Edit / Write calls, and that the report comes back with its `[cc-subagent-bridge]` line.
4. Start another one and stop it with TaskStop.

Say in the pull request what you tried.

## Pull requests

- Keep a pull request to one change, and describe what it fixes or adds and why.
- Match the surrounding code: TypeScript without semicolons, single quotes, two-space indentation, and short comments that explain why rather than what.
- Write commit messages as a short summary in the imperative ("Show codex commands live"), with a body when the reason is not obvious.
- Update both `README.md` and `README.zh-CN.md` when behaviour or settings change.
- Add an entry to `CHANGELOG.md`.

## Releases

The maintainer cuts releases:

1. Bump `version` in `.claude-plugin/plugin.json`, `VERSION` in `bin/codex-agent.mjs` and `bin/agy-agent.mjs`, and `serverInfo.version` in `bin/agy/mcp-bridge-server.mjs`.
2. Move the changelog entries under the new version.
3. After merging, tag the release with `claude plugin tag --push`, which creates `cc-subagent-bridge--v<version>`, and publish a GitHub release from the tag.

## Code of Conduct

Everyone taking part in this project is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
