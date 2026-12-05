# Codex Regression Baseline (`fake-codex.mjs`)

Captured on the unmodified `cc-codex-bridge` v0.3.0 (`hooks/register.ts` + `bin/codex-agent.mjs`) with `codexPath` pointed to `test/fixtures/fake-codex.mjs`, `--permission-mode acceptEdits`.

## 1. Single-Turn Task (`@codex name=golden-single`)

- **Mirrored tool sequence**:
  1. `Bash` (`{"command":"echo fake-codex-ok"}`) → `"fake-codex-ok"` (`is_error: false`)
  2. `Edit` (`{"replace_all":false,"file_path":"<cwd>/fake-demo.txt","old_string":"line1\nold\nline3","new_string":"line1\nnew\nline3"}`) → updated successfully
- **Task progress**: `Running echo fake-codex-ok` (`Bash`) → `Editing fake-demo.txt` (`Edit`)
- **Final report & tail line**:
  ```text
  Fake codex completed turn. Input: Say hello.

  [cc-codex-bridge] codex session claude-subagent-golden-single · thread 01900000-0000-7000-8000-000000000001 · fake-codex-1/high · sandbox workspace-write · session tokens 1.2k in (200 cached) / 80 out
  ```

## 2. Mid-Turn `SendMessage` (`@codex name=golden-slow` + `SLOW_TURN` + `STEER_MSG_1`)

- **Mirrored tool sequence**:
  1. `Bash` (`{"command":"echo slow-start"}`) → `"slow-start"`
  2. `Edit` (`<cwd>/fake-demo.txt`)
- **Subagent commentary / text**:
  - `Ack steer: STEER_MSG_1`
- **Final report & tail line**:
  ```text
  Fake codex completed turn. Steered: STEER_MSG_1 Input: SLOW_TURN

  [cc-codex-bridge] codex session claude-subagent-golden-slow · thread 01900000-0000-7000-8000-000000000002 · fake-codex-1/high · sandbox workspace-write · session tokens 1.2k in (200 cached) / 80 out
  ```

## 3. Post-Completion `SendMessage` Continuation (`FOLLOWUP_MSG_2`)

- **Mirrored tool sequence**:
  1. `Bash` (`{"command":"echo fake-codex-ok"}`) → `"fake-codex-ok"`
  2. `Edit` (`<cwd>/fake-demo.txt`)
- **Final report & tail line** (same `threadId` `01900000-0000-7000-8000-000000000002`):
  ```text
  Fake codex completed turn. Input: FOLLOWUP_MSG_2

  [cc-codex-bridge] codex session claude-subagent-golden-slow · thread 01900000-0000-7000-8000-000000000002 · fake-codex-1/high · sandbox workspace-write · session tokens 1.2k in (200 cached) / 80 out
  ```

## 4. `TaskStop` (`@codex name=golden-stop` + `WAIT_FOR_INTERRUPT`)

- **Mirrored tool sequence**:
  1. `Bash` (`{"command":"sleep 30"}`) started (`task_progress: Running sleep 30`)
  2. Interrupted via `TaskStop` (`task_notification`: `status: "stopped"`, `summary: "Golden interrupt"`)
- **Leftover processes**: none (`pgrep -fl 'fake-codex.mjs|codex-agent.mjs'` empty after stop)

## 5. `/codex` Command Output

```text
cc-codex-bridge: cc-codex-bridge settings (/config):
  model inherit · effort inherit · fast inherit · sandbox follow-claude · approval follow-claude
codex's own config (what `inherit` means here):
  model fake-codex-1 · effort high · service tier default · sandbox workspace-write · approval never
codex subagent sessions in <cwd>:
  claude-subagent-golden-stop  01900000-0000-7000-8000-000000000003  fake-codex-1  <timestamp>
  claude-subagent-golden-slow  01900000-0000-7000-8000-000000000002  fake-codex-1  <timestamp>
  claude-subagent-golden-single  01900000-0000-7000-8000-000000000001  fake-codex-1  <timestamp>
Open one in Codex: codex resume <name>
Plugin order: cc-codex-bridge comes last, so every mod sees codex tool calls.
```
