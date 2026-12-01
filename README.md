# GeminiBridge

A headless **Gemini subagent for Claude Code**, exposed as an MCP server. It reuses the Google
session of the installed **Gemini desktop app** (its Chromium cookies) to talk to
`gemini.google.com` directly — **no API key**.

> Windows-only. The MCP server id is `gembridge` (the tool names are `gemini_ask`,
> `gemini_agent_*`). Requires Node 22+ (uses the built-in `node:sqlite`) and the Gemini desktop
> app signed in.

> Status: scaffolding. The chat protocol (`batchexecute`) is captured in Phase 1; the client and
> tools are implemented in Phases 2–3. See [`docs/protocol.md`](docs/protocol.md).

## Tools (planned)
- `gemini_ask(prompt, model?)` — one-shot question to Gemini.
- `gemini_agent_start(task, folder, model?, timeout_min?)` — run a coding task in a **scratch
  copy** of `folder` (never the real folder); our own agent loop drives Gemini.
- `gemini_agent_result(job_id, wait_sec?)` — summary + reviewable diff.
- `gemini_agent_list()` / `gemini_agent_cleanup(job_id)`.

## How it works
1. **Cookies** — read + decrypt the desktop app's cookie store
   (`%APPDATA%\Gemini\Network\Cookies`, key in `%APPDATA%\Gemini\Local State`). Sign-in stays in
   the official app; GemBridge never handles a password.
2. **Auth** — Google `SAPISIDHASH` scheme (`Authorization` header) + `X-Goog-AuthUser`, origin
   `https://gemini.google.com`.
3. **Chat** — scrape the per-session `SNlM0e` / `cfb2h` tokens from `/app`, POST the
   StreamGenerate RPC to `/_/BardChatUi/data/batchexecute`, parse the nested-JSON reply.

## Build & run
```powershell
npm install
npm run build
node dist/scripts/smoke.js "say hello in one word"
```
Register with Claude Code (user scope):
```powershell
claude mcp add --scope user gembridge -- node C:\Users\stlaq\Desktop\AI\GemBridge\dist\src\index.js
```

## Caveats
Uses the consumer Gemini web product (outside Google's API terms); the undocumented protocol and
rotating `__Secure-1PSIDTS` cookie make it brittle; the agent loop on a chat-only model is
best-effort and always returns a diff for review.

The Gemini app can hold its cookie DB locked while running. GemBridge caches cookies
(DPAPI-encrypted, at `%LOCALAPPDATA%\gembridge\cookies.dpapi`) and falls back to the cache when the
DB is locked, so it keeps working while the app is open. To keep the cache valid it auto-refreshes
the rotating `__Secure-1PSIDTS` token from the long-lived `__Secure-1PSID` (Google's RotateCookies
endpoint) on each session — so the cache doesn't go stale even when the DB stays locked. A one-time
readable moment (app idle or closed once) is still needed to seed the cache initially.

## The GemBridge Gem
Chats go to a Gemini **Gem** ("GemBridge", id `6524b2ed55e3`) whose standing instructions keep
Gemini in the bridge's reply format on every turn. The instructions live in
[`docs/gem-instructions.md`](docs/gem-instructions.md); keep the Gem (gemini.google.com/gems/edit/<id>)
in sync with that file. The request carries the Gem id at slot 19 of the inner `f.req` array
(captured from the web app on 2026-12-01). `GEMBRIDGE_GEM_ID=<id>` picks another Gem,
`GEMBRIDGE_NO_GEM=1` uses plain Gemini, and a new chat's last retry drops the Gem automatically.
The Gem must belong to the same Google account as the Gemini desktop app.

## Model choice (changed 2026-12-01)
Since the 2026-12-01 Gemini web build, every explicit model pick from GemBridge is refused with a
canned "I'm having a hard time fulfilling your request" (the web app's own request also carries an
anti-abuse token a headless client can't produce). GemBridge therefore sends **no model header by
default**, and your account's default model answers. Opt back in with `GEMBRIDGE_NEON=1` or
`GEMBRIDGE_MODEL_HEADER='<raw jspb>'`; with a model pick, the companion `x-goog-ext-525005358`,
`73010989` and `73010990` headers are sent as the web app does. Canned failure replies are treated
as errors and retried, and the last retry always drops the model pick (and, for a new chat, the Gem).
