# GemBridge MCP Tools Usage

GemBridge exposes Google Gemini as an MCP server over stdio with one read-only prompt tool and four scratch-workspace agent tools.

> **Model:** GemBridge defaults to **Gemini 4 Neon ("Deeper analysis") with Medium reasoning**, using a selector header captured from the Gemini desktop app. Tune the thinking level with `GEMBRIDGE_THINKING=0|1|2` (Low/Medium/High; higher is deeper but much slower). Set `GEMBRIDGE_NO_MODEL_HEADER=1` to inherit the app's selected model instead, or `GEMBRIDGE_MODEL_HEADER='<raw value>'` to force another. See `docs/protocol.md`.

## Agent autonomy & callbacks

- **`mode: "branch"`** on `gemini_agent_start` — instead of a scratch copy + diff, the agent works on a real git branch `gembridge/<id>` (via a worktree, so your current branch is untouched), applies and **commits** its changes, and runs the project's tests/build itself (`node_modules` is linked in). Review the branch, then `git merge gembridge/<id>`. `mode: "diff"` (default) is the safe scratch-copy behavior.
- **`ask_claude` + `gemini_agent_reply`** — the agent can pause to ask Claude a question mid-task. `gemini_agent_result` surfaces it as "waiting for Claude"; answer with `gemini_agent_reply(job_id, answer)` and the agent resumes with full context.
- **`gemini_agent_result` polls** — it blocks at most ~55s (under MCP client timeouts) and returns `status: running` if the job isn't done; call it again to keep waiting.

## `gemini_ask`

Ask Gemini a question headlessly without touching the filesystem and return its text response.

- **Parameters:**
  - `prompt` (`string`, required): Self-contained prompt with all needed context (no secrets).
  - `model` (`string`, optional): Gemini model override.

- **Example:**

```json
{
  "tool": "gemini_ask",
  "arguments": {
    "prompt": "Explain the difference between synchronous and asynchronous iterators in TypeScript."
  }
}
```

## `gemini_agent_start`

Start an autonomous Gemini coding agent on a task inside an isolated scratch copy of `folder` (leaving the original folder untouched and excluding secret-looking files) and return a `job_id`.

- **Parameters:**
  - `task` (`string`, required): Complete, self-contained task brief (no secrets).
  - `folder` (`string`, required): Path to the target project folder to copy into a scratch workspace.
  - `model` (`string`, optional): Gemini model override.
  - `timeout_min` (`number`, optional): Positive integer timeout in minutes (max `120`; defaults to `30`).
  - `max_iterations` (`number`, optional): Positive integer loop limit (max `100`; defaults to `40`).

- **Example:**

```json
{
  "tool": "gemini_agent_start",
  "arguments": {
    "task": "Add unit tests for workspace diffing.",
    "folder": "/path/to/project",
    "timeout_min": 15
  }
}
```

## `gemini_agent_result`

Wait up to `wait_sec` for a running agent job to finish, then return its status, summary, actions taken, changed files, and unified diff relative to the original folder.

- **Parameters:**
  - `job_id` (`string`, required): Identifier returned by `gemini_agent_start`.
  - `wait_sec` (`number`, optional): Integer seconds to wait (0 to `1200`; defaults to `600`).

- **Example:**

```json
{
  "tool": "gemini_agent_result",
  "arguments": {
    "job_id": "job_abc123",
    "wait_sec": 120
  }
}
```

## `gemini_agent_list`

List all agent jobs started in the current server session along with their status, target folder, and truncated task.

- **Parameters:** None.

- **Example:**

```json
{
  "tool": "gemini_agent_list",
  "arguments": {}
}
```

## `gemini_agent_cleanup`

Delete the scratch workspace for a completed or rejected job and remove it from the active session map.

- **Parameters:**
  - `job_id` (`string`, required): Identifier of the job whose scratch copy should be removed.

- **Example:**

```json
{
  "tool": "gemini_agent_cleanup",
  "arguments": {
    "job_id": "job_abc123"
  }
}
```
